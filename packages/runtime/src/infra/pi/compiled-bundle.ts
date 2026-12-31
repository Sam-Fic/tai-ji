/**
 * Pi-Bolt AOT bundled 二进制装配（compiled-bundle）：runtime 侧判定 + spawn 参数转换。
 *
 * 背景（Pi-Bolt `build.mjs bundle` 产物形态）：pi 可执行文件同目录带 build-info.json
 * （mode=bundle + plugins 清单），编译进二进制的扩展是 builtin 形态——必须经
 * `--extension builtin:<pkg>` 显式装载（主 agent 模板恒带 --no-extensions，不自动加载），
 * 不能再传磁盘路径（会绕过 AOT / 重复加载）；编译产物不自动挂载包内 pi.skills，须为
 * 每个被编译且启用的扩展补显式 skill 路径；扩展内资源路径被烘焙为构建时路径，spawn env
 * 须注入 TAIJI_EXTENSIONS_ROOT（staged 扩展 scope 根，扩展侧读该 env fallback）。
 *
 * 判定纪律：只认 build-info.json（mode==='bundle' 且 plugins 为非空 string 数组）。
 * 不用 `--version` 输出里的 Pi-Bolt 字样判定——engine-only base 同样由 Pi-Bolt 分发但
 * 无编译扩展，传 builtin:pi-* 会坏。piPath==='pi'（PATH 解析）一律视为非 bundled：
 * PATH 上二进制的同目录不可信，保持零行为变化。
 *
 * 失败立场：所有磁盘读取/解析失败静默降级为「非 bundled」（返回 undefined，不抛）——
 * 本模块是 spawn 链的装饰层，判定失败必须退回磁盘 --extension 原语义，而不是阻断 spawn。
 * staged 包 package.json 的 pi.skills 读取失败跳过对应条目（skills 缺失只损失能力面，
 * 不阻断会话启动）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { TAIJI_EXTENSIONS_ROOT_ENV } from '@taiji/shared'

/** Pi-Bolt bundle 产物同目录的 build-info.json 判定信息（只保留 runtime 关心的字段）。 */
export type CompiledBundleInfo = {
  /** 产物形态标记；本模块只接受 'bundle'（含编译扩展的 AOT 形态）。 */
  mode: 'bundle'
  /** 编译进二进制的扩展包名清单（staged 目录名形态，如 'pi-artifact'，不含 scope）。 */
  plugins: string[]
  /** 产物锚定的上游 pi 版本（诊断信息，缺失容忍）。 */
  piVersion?: string
  /** Pi-Bolt 自身版本（诊断信息，缺失容忍）。 */
  piBoltVersion?: string
}

/**
 * 读 pi 可执行文件同目录的 build-info.json，判定是否为 Pi-Bolt bundled 二进制。
 *
 * - `piPath === 'pi'`（PATH 兜底）或 dirname 为空 → undefined（同目录不可信/不存在）。
 * - 读取、JSON 解析异常或结构不符（mode 非 'bundle'、plugins 空或含非 string、
 *   可选版本字段非 string）→ undefined，不抛。
 * - 不缓存：每次 spawn 一次小文件读取（createSession 频率低），换取零缓存失效问题
 *   （二进制被替换后新会话即时反映新产物）与无状态测试。
 */
/** build-info.json 的结构化切片（逐字段 unknown 守卫）。 */
type BuildInfoShape = {
  mode?: unknown
  plugins?: unknown
  piVersion?: unknown
  piBoltVersion?: unknown
}

function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((p): p is string => typeof p === 'string')
}

/** 可选字符串字段守卫：缺省合法，在场必须 string（null 等其它形态不合法）。 */
function isOptionalString(v: unknown): v is string | undefined {
  return v === undefined || typeof v === 'string'
}

/** 读 piPath 同目录的 build-info.json（缺失/不可解析/裸 'pi' 均返回 undefined）。 */
function readBuildInfoRaw(piPath: string): unknown {
  if (piPath.length === 0 || piPath === 'pi') return undefined
  const dir = dirname(piPath)
  if (dir.length === 0) return undefined
  try {
    return JSON.parse(readFileSync(join(dir, 'build-info.json'), 'utf-8'))
  } catch {
    return undefined
  }
}

export function readCompiledBundleInfo(piPath: string): CompiledBundleInfo | undefined {
  const raw = readBuildInfoRaw(piPath)
  if (raw === null || typeof raw !== 'object') return undefined
  const shape = raw as BuildInfoShape
  if (shape.mode !== 'bundle') return undefined
  if (!isNonEmptyStringArray(shape.plugins)) return undefined
  if (!isOptionalString(shape.piVersion) || !isOptionalString(shape.piBoltVersion)) return undefined
  const plugins: string[] = shape.plugins
  return {
    mode: 'bundle',
    plugins: [...plugins],
    ...(shape.piVersion !== undefined ? { piVersion: shape.piVersion } : {}),
    ...(shape.piBoltVersion !== undefined ? { piBoltVersion: shape.piBoltVersion } : {}),
  }
}

/**
 * 解析 staged 扩展 scope 根（`<root>/@zhushanwen`，builtin 包目录的父目录）。
 *
 * 双形态对齐 extension-resolver.scanBundledExtensions 的既有先例：
 * - packaged：projectRoot = Resources（runtime sidecar 的 cwd，即 process.resourcesPath
 *   语义）→ `<projectRoot>/extensions/@zhushanwen`；
 * - dev：projectRoot = apps/electron → `<projectRoot>/resources/extensions/@zhushanwen`。
 *
 * 目录不存在返回 undefined——调用方据此保持磁盘 --extension 原语义并留痕诊断。
 */
export function resolveBundledExtensionsRoot(projectRoot: string, packaged: boolean): string | undefined {
  const root = packaged
    ? join(projectRoot, 'extensions', '@zhushanwen')
    : join(projectRoot, 'resources', 'extensions', '@zhushanwen')
  return existsSync(root) ? root : undefined
}

/** 参与 compiled 装配判定的 spawn 选项子集（RpcClientOptions 的结构化最小切片）。 */
export type CompiledSpawnOptions = {
  /** 原 skill 路径（保持顺序在前）。 */
  skillPaths?: string[]
  /** 原扩展磁盘路径列表（待转换判定）。 */
  extensionPaths?: string[]
  /** pi `--no-skills` 语义；true 时不追加包 skills（调用方原样传递，不清空）。 */
  noSkills?: boolean
}

/** transformCompiledSpawnOptions 的产出（compiledExtensionCount 仅作诊断，不入 RpcClient options）。 */
export type CompiledSpawnTransformResult = {
  /** 转换后的 skill 路径（原路径在前 + 命中包的 pi.skills 追加；整体为空时 undefined）。 */
  skillPaths?: string[]
  /** 转换后的扩展参数列表（命中包 → `builtin:<pkg>`；未命中保持原路径；原 undefined → undefined）。 */
  extensionPaths?: string[]
  /** 被转换为 builtin: 形态的扩展数（0 = 未命中任何编译扩展）。 */
  compiledExtensionCount: number
}

/**
 * 判定 candidate 是否为 root 的**真子路径**（resolve + relative 归一后比较）。
 * rel 为空（candidate === root 自身）、以 '..' 逃逸或绝对（跨盘符等）均不算在内——
 * 防同前缀字符串伪装（`<root>-evil` 不命中）。
 */
function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 读 staged 包 package.json 的 `pi.skills`（string[]），收集可用的 skill 目录绝对路径。
 * 逐项 resolve 到包目录内（防逃逸）且目录存在才收集；读取/解析失败返回空列表不抛。
 */
function collectPackageSkillPaths(pkgDir: string): string[] {
  let doc: unknown
  try {
    doc = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf-8'))
  } catch {
    return []
  }
  if (doc === null || typeof doc !== 'object') return []
  const skills = (doc as { pi?: { skills?: unknown } }).pi?.skills
  if (!Array.isArray(skills)) return []
  const out: string[] = []
  for (const entry of skills) {
    if (typeof entry !== 'string') continue
    const skillDir = resolve(pkgDir, entry)
    if (!isWithinRoot(pkgDir, skillDir)) continue
    if (!existsSync(skillDir)) continue
    out.push(skillDir)
  }
  return out
}

/**
 * 把磁盘 --extension / --skill 参数转换为 Pi-Bolt bundled 形态（纯函数，不 mutate 入参）。
 *
 * 规则：
 * - extensionPaths 逐项判定：resolve 后必须位于 extensionsRoot 内且为 scope 根的**一层**
 *   直系包目录（含子路径保守不转换），包名命中 bundleInfo.plugins 才转换——命中改写为
 *   `builtin:<pkg>`，未命中保留原路径。
 * - 命中的包读 staged package.json 的 pi.skills（存在且目录在包内才收集），在 noSkills
 *   !== true 时追加到原 skillPaths 之后（原顺序在前、整体去重；合并为空返回 undefined，
 *   与 options.skillPaths 的「undefined/[] 均无 --skill」语义对齐）。
 * - noSkills === true 时跳过包 skills 收集与追加，skillPaths 原样返回（不清空调用方
 *   传入值——buildPiMainAgentArgs 会传 --no-skills，技能开关由该 flag 表达）。
 * - extensionPaths 原 undefined → 结果 undefined（保持「无 --extension」语义）。
 */
export function transformCompiledSpawnOptions(
  options: CompiledSpawnOptions,
  args: { bundleInfo: CompiledBundleInfo; extensionsRoot: string },
): CompiledSpawnTransformResult {
  const rootAbs = resolve(args.extensionsRoot)
  const pluginSet = new Set(args.bundleInfo.plugins)

  let compiledExtensionCount = 0
  const compiledPkgNames = new Set<string>()
  const extensionPaths = options.extensionPaths === undefined
    ? undefined
    : options.extensionPaths.map((extPath) => {
      const extAbs = resolve(extPath)
      if (!isWithinRoot(rootAbs, extAbs)) return extPath
      const segments = relative(rootAbs, extAbs).split(sep)
      // 只转换 scope 根的一层直系包目录；带子路径保守不转换（子路径不是 builtin 装载形态）。
      if (segments.length !== 1) return extPath
      const pkgName = segments[0] ?? ''
      if (pkgName.length === 0 || !pluginSet.has(pkgName)) return extPath
      compiledExtensionCount += 1
      compiledPkgNames.add(pkgName)
      return `builtin:${pkgName}`
    })

  let skillPaths: string[] | undefined
  if (options.noSkills === true) {
    // --no-skills 语义在 flag 上，不在路径清空上：原样保留调用方传入值。
    skillPaths = options.skillPaths === undefined ? undefined : [...options.skillPaths]
  } else {
    const merged: string[] = []
    const seen = new Set<string>()
    for (const p of options.skillPaths ?? []) {
      if (!seen.has(p)) {
        seen.add(p)
        merged.push(p)
      }
    }
    for (const pkgName of compiledPkgNames) {
      for (const skillDir of collectPackageSkillPaths(join(rootAbs, pkgName))) {
        if (!seen.has(skillDir)) {
          seen.add(skillDir)
          merged.push(skillDir)
        }
      }
    }
    skillPaths = merged.length > 0 ? merged : undefined
  }

  return { skillPaths, extensionPaths, compiledExtensionCount }
}

/**
 * 构建 bundled 扩展的 spawn env 注入（键 = TAIJI_EXTENSIONS_ROOT，值 = staged 扩展
 * scope 根绝对路径）。扩展侧读该 env 做烘焙资源路径的运行时 fallback。
 */
export function buildCompiledExtensionsEnv(extensionsRoot: string): Record<string, string> {
  return { [TAIJI_EXTENSIONS_ROOT_ENV]: extensionsRoot }
}
