/**
 * local-file:// 协议路径白名单构造（纯函数，integrity-hardening §3.2 D2a）。
 *
 * 白名单只含可信子集（各项的为什么）：
 *   - appPath（app.getAppPath()）：app 资源目录（dev 装配下 = apps/electron 子目录，
 *     非项目根——见 projectRoot 条目）
 *   - dataDir（getDataDir()）：taiji 数据目录（动态推导，dev=~/.taiji-dev，
 *     符合架构约定 #2）。+ <dataDir>/attachments：旧布局遗留放行成员（域 1/3
 *     落盘已换根 `<root>/<sid>/{attachments,image-cache}/`，被 dataDir 整前缀涵盖，
 *     去留 deferred——见 computeLocalFilePrefixes 成员声明处注释）
 *   - 会话项目 `.tmp/` 子树（动态派生成员，2026-10-15 ADR-0118 决策②代价修订 3d）：
 *     应用全部会话的项目根（session cwd）下的 `.tmp/` 子树。派生不经 renderer
 *     （决策②否决的 session cwd 动态注册不回归）：main 自有 sessions 目录
 *     （getPiSessionsDir，`<dataDir>/agent/sessions/<encodeCwd>/`）的 encodeCwd 目录名
 *     与候选路径做正向对拍（见 isPathUnderSessionTmp）。风险 = 用过项目集合的 .tmp/
 *     可读，与 ~/Downloads 既有用户内容成员同粒度（且该 .tmp 本就是对应 session agent
 *     可全量读写的域）。仅限 `.tmp` 字面量——项目其余路径仍不可预览（已接受代价保留）
 *   - projectRoot（仅 dev + 装配器注入）：worktree 项目根。dev-instance.mjs 装配的
 *     electron cwd/appPath 都指向 apps/electron 子目录，对话流 <img src="docs/...">
 *     等相对路径解析出的项目根下用户文件命中不了前两者——本成员恢复「项目根」语义
 *     （local-file 图片预览主场景）。是否注入由 main.ts 调用侧条件展开裁决
 *     （isDev && TAIJI_DEV_PROJECT_ROOT），本纯函数不按 isPackaged 过滤——打包态
 *     env 不会被装配器注入，泄漏防线在调用侧双保险
 *   - cwd（仅 dev）：当前项目工作目录。
 *     [HISTORICAL] W3→D2a：打包态剔除 cwd——macOS 打包版从 Finder/Dock 启动时进程
 *     cwd 是 /，前缀匹配 startsWith('/') 对任意绝对路径恒真，白名单塌缩为全盘，
 *     原 [HISTORICAL] 注释「绝不放行 ~ 本身」的护栏被运行时环境击穿。不变量的
 *     守护从注释移到单测：main/test/local-file-prefixes.test.ts
 *     （打包态不含文件系统根 / 不含 homedir 本身）
 *   - tmpdir（os.tmpdir()）：临时文件（导出/截图等 + landing 态图片降级路径）
 *   - 特定用户子目录：~/Documents / ~/Desktop / ~/Downloads（用户内容常见位置）。
 *     绝不放行 ~ 本身（含 ~/.ssh、~/.aws 等敏感文件）——同上由单测守护
 *
 * 每项追加 path.sep 后缀，防止前缀误判（/Users/foo 匹配到 /Users/foobar）。
 *
 * 依赖方向：无下游（纯函数，node:path / node:os / node:fs）；白名单前缀判定
 * isPathInAllowedPrefixes 与构造 computeLocalFilePrefixes 是同一白名单域的「判定/构造」
 * 两半，同居本文件（原在 gateway/input-validators 属历史位置，下沉消解
 * gateway→utils→gateway 模块环）。被 main.ts 的协议 handler 与
 * gateway/local-file-handlers 的 servable/read IPC 共用（chat-html-support §6.4 D4
 * 「同一谓词」/ §6.9 D9）。
 */
import path from 'node:path'
import { readFileSync as fsReadFileSync, readdirSync as fsReaddirSync, realpathSync as fsRealpathSync, statSync as fsStatSync } from 'node:fs'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { encodeCwd, getSessionStoreDir, isPiSessionId } from '@taiji/shared/paths'
import { expandLocalFilePath } from './path.js'
import type {
  LocalFileOpenResult,
  LocalFileReadReason,
  LocalFileReadResult,
  LocalFileServableReason,
  LocalFileServableResult,
} from '@taiji/shared'

// local-file 三条 IPC 通道的 payload 类型定义 SSOT = `@taiji/shared`
// （packages/shared/src/ipc-payloads.ts，C-comm-22 唯一类型源）；此处 re-export 保持
// gateway/local-file-handlers 与单测的既有消费方（本地探测结果 LocalFileProbeResult
// 仍在本模块扩展）。
export type {
  LocalFileOpenResult,
  LocalFileReadReason,
  LocalFileReadResult,
  LocalFileServableReason,
  LocalFileServableResult,
}

/** computeLocalFilePrefixes 入参（全部环境参数显式注入，便于单测） */
export interface LocalFilePrefixOptions {
  /** app.isPackaged：打包态剔除 cwd（cwd 语义已失效） */
  isPackaged: boolean
  /** process.cwd()：dev 态的项目工作目录 */
  cwd: string
  /** app.getAppPath()：app 资源目录（缺省跳过该项） */
  appPath?: string
  /**
   * dev 装配器（dev-instance.mjs）注入的项目根（worktree 根）——electron
   * cwd/getAppPath 在 dev 装配下是 apps/electron，白名单需要项目根成员才能放行
   * session cwd 下的用户文件（对话流 <img src="docs/..."> 相对路径解析）。仅 dev
   * 态由 main.ts 调用侧条件展开传入（isDev && TAIJI_DEV_PROJECT_ROOT），打包态
   * 必须缺省（装配器不注入 + 调用侧 isDev 双重防泄漏）。
   */
  projectRoot?: string
  /** getDataDir()：taiji 数据目录（缺省跳过该两项） */
  dataDir?: string
  /** os.tmpdir()（缺省跳过该项） */
  tmpdir?: string
  /** 用户 home（缺省回退 os.homedir()，与 expandLocalFilePath 同范式） */
  home?: string
}

/**
 * 构造 local-file:// 协议的允许前缀列表（每项带 trailing path.sep）。
 *
 * 打包态剔除 cwd（D2a 检查）；dev 态保留。home 缺省回退 os.homedir()。
 * 可选路径参数缺省时跳过对应项（测试可用最小入参驱动）。
 * projectRoot 是 dev-only 成员，本函数对传入值无条件拼入——是否传（即打包态
 * 不出现该成员）由 main.ts 调用侧 isDev && TAIJI_DEV_PROJECT_ROOT 条件展开裁决。
 */
export function computeLocalFilePrefixes(opts: LocalFilePrefixOptions): string[] {
  const sep = path.sep
  const home = opts.home ?? homedir()
  const userContentSubdirs = ['Documents', 'Desktop', 'Downloads'].map(d => path.join(home, d))
  const prefixes: string[] = [
    ...(opts.appPath ? [opts.appPath] : []),
    // attachments / cache/images：旧布局遗留放行成员（域 1/3 落盘已换根
    // `<root>/<sid>/{attachments,image-cache}/`，新树路径由下方 dataDir 整前缀涵盖，
    // 移除本两成员无行为差异——成员去留随下一批代码改动裁决）。用户自产图片目录，
    // 安全粒度等同 tmpdir，整前缀放行（protocol handler 无状态拿不到 session 上下文，
    // 无法按 session 推导）。
    ...(opts.dataDir
      ? [opts.dataDir, path.join(opts.dataDir, 'attachments'), path.join(opts.dataDir, 'cache', 'images')]
      : []),
    // projectRoot：dev 装配器注入的 worktree 根（cwd/appPath 在 dev 装配下都是
    // apps/electron 子目录，命中不了项目根下的用户文件）。dev-only 职责在调用侧。
    ...(opts.projectRoot ? [opts.projectRoot] : []),
    // D2a：打包态 cwd 不可信（Finder 启动时 = /，全盘放行），dev 态保留
    ...(opts.isPackaged ? [] : [opts.cwd]),
    ...(opts.tmpdir ? [opts.tmpdir] : []),
    ...userContentSubdirs,
  ]
  return prefixes.map(p => (p.endsWith(sep) ? p : p + sep))
}

/**
 * 校验路径是否在允许的前缀目录内（防目录穿越 + 符号链接外逃）。
 * 用于 local-file:// 协议 handler 与 local-file 三条 IPC 通道的准入判定。
 *
 * 两次匹配：resolved.startsWith(prefix) 或精确等于（resolved + sep === prefix）。
 *
 * **符号链接复核（纵深）**：词法命中后再按真实路径复核——白名单目录内一个指向
 * 白名单外的符号链接不得把读取面/打开面带出白名单（`.tmp` 域的 S-6 复核同立场）。
 * 真实路径先与词法前缀集比对；不中时再与前缀自身的真实形态比对（前缀本身可能是
 * 符号链接：macOS `os.tmpdir()` 的 `/var` → `/private/var`、用户内容目录挂载在别的
 * 卷）——两种形态都中才算合法。目标不存在（ENOENT——尚未创建的合法路径）回落
 * 词法判定，不比复核前更紧，存在性检查后续自然接住。
 *
 * 检查顺序是安全性质：词法越界路径不触 fs（不构成任意路径的存在性探测通道）。
 *
 * @param filePath 待校验路径
 * @param allowedPrefixes 允许的根目录列表（调用方负责追加 path.sep 后缀）
 * @param fs 符号链接解析切面（缺省 node:fs；单测注入桩）
 * @returns true=在白名单内 / false=越界
 */
export function isPathInAllowedPrefixes(
  filePath: string,
  allowedPrefixes: readonly string[],
  fs: Pick<SessionTmpDirFs, 'realpathSync'> = {},
): boolean {
  const resolved = path.resolve(filePath)
  if (!matchesAnyPrefix(resolved, allowedPrefixes)) return false
  try {
    const realpath = fs.realpathSync ?? defaultRealpath
    const real = realpath(resolved)
    if (matchesAnyPrefix(real, allowedPrefixes)) return true
    // 前缀自身是符号链接的形态：真实路径落在前缀的真实根下同样合法
    return allowedPrefixes.some((prefix) => {
      try {
        return matchesAnyPrefix(real, [withTrailingSep(realpath(prefix))])
      } catch {
        return false
      }
    })
  } catch {
    // 目标尚不存在 / 不可解析：词法已命中，后续存在性检查报 not_found
    return true
  }
}

/** 词法前缀命中（带 trailing sep 防 /Users/foo 匹配 /Users/foobar；目录自身精确匹配） */
function matchesAnyPrefix(resolvedPath: string, allowedPrefixes: readonly string[]): boolean {
  const sep = path.sep
  return allowedPrefixes.some(p => resolvedPath.startsWith(p))
    || allowedPrefixes.some(p => resolvedPath + sep === p)
}

function withTrailingSep(prefix: string): string {
  return prefix.endsWith(path.sep) ? prefix : prefix + path.sep
}

// ── 会话项目 `.tmp/` 子树准入（2026-10-15 ADR-0118 决策②代价修订 3d）──────────────────
// 「项目目录内 HTML 不可应用内预览」的已接受代价按用户裁决修订：应用全部会话的项目根
// （session cwd）下的 `.tmp/` 子树加入三面准入（协议 handler / servable 预检 / read 通道）。
// 成员派生不经 renderer（决策②否决的 session cwd 动态注册不回归——无新 IPC、无注册
// 时序、无预检对注册依赖）：main 自有 sessions 目录（getPiSessionsDir，
// `<dataDir>/agent/sessions/<encodeCwd>/`）的 encodeCwd 目录名与候选路径做正向对拍。
// encodeCwd 把 / \ : 归并为 `-`（不可反向解码），但正向对拍无歧义：候选 cwd 只能取自
// 被验路径里 `/.tmp/` 边界的前缀段（结构性约束，非任意字符串），逐候选 encode 后比对
// 目录名集。每次准入现算（readdir 本地 fs µs 级），无缓存无时间平抑面（ADR-0122 事实
// 驱动：磁盘目录集即事实源，读时直查）。

/** 会话项目准入子树段字面量（单一收敛；扩展新子目录改此处 + 同步 ADR/design 注记） */
const SESSION_PROJECT_TMP_SEGMENT = '.tmp'

/** 目录枚举 fs 切面（缺省 node:fs；单测注入桩） */
export interface SessionTmpDirFs {
  readdirSync?: (dir: string) => string[]
  /** 符号链接解析（isPathUnderSessionTmp 的 realpath 复核消费；缺省 node:fs） */
  realpathSync?: (p: string) => string
}

function defaultReaddir(dir: string): string[] {
  return fsReaddirSync(dir)
}

function defaultRealpath(p: string): string {
  return fsRealpathSync(p)
}

/**
 * 收集 sessions 目录下的 encodeCwd 子目录名集（会话项目 `.tmp/` 准入的目录集来源）。
 *
 * 只认 `--...--` 形态（encodeCwd 产物）；枚举失败（缺目录 / 权限）→ 空集（准入从紧，
 * 不构成放行）：ENOENT 静默（无会话目录 = 无会话项目，常态），其余异常经 onError
 * 旁路出声（与探针异常同一可见性约定，不静默吞掉）。
 */
export function collectSessionTmpEncodeCwdDirs(
  sessionsDir: string,
  fs: SessionTmpDirFs = {},
  onError?: (err: unknown, dir: string) => void,
): ReadonlySet<string> {
  let entries: string[]
  try {
    entries = (fs.readdirSync ?? defaultReaddir)(sessionsDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') onError?.(err, sessionsDir)
    return new Set()
  }
  return new Set(entries.filter(e => e.startsWith('--') && e.endsWith('--')))
}

/**
 * 规范化后的绝对路径是否落在某会话项目的 `.tmp/` 子树内（encodeCwd 正向对拍）。
 *
 * resolvedPath 必须已 path.resolve 规范化（谓词入口职责）——`..` 穿越已在 resolve 层
 * 折叠，对拍基于最终形态：`<cwd>/.tmp/../../other` 折叠后脱离 `.tmp` 前缀，不误放行。
 * Windows 形态：path.sep 为 `\` 时按同长斜杠归一副本找边界，边界切片取原生形态
 * （两个形态逐字符等长，索引可直映射；encodeCwd 对 / \ : 归一并存）。
 *
 * 词法命中后做 `realpathSync` 复核（S-6）：`.tmp/` 准入只按词法形态判定时，模型可控
 * 符号链接可让 `.tmp/` 下路径指向任意文件经预览通道读出。复核按**同一会话 cwd 的真实
 * 形态**比对——真实目标必须仍在 realpath(匹配 cwd) + `/.tmp` 下：
 *   - 阻止 `.tmp` 内符号链接外逃；
 *   - 同时不误拒符号链接父目录的 cwd（macOS `/var` → `/private/var`：词法 cwd 与会话
 *     目录名一致，真实路径按真实 cwd 复核后仍属于同一 .tmp 域）。
 * 目标或 cwd 不存在（ENOENT——尚未创建的合法路径 / 已删除的项目）等异常回落词法判定
 * （不比复核前更紧，后续存在性检查自然接住）。
 */
export function isPathUnderSessionTmp(
  resolvedPath: string,
  encodeCwdDirs: ReadonlySet<string>,
  fs: Pick<SessionTmpDirFs, 'realpathSync'> = {},
): boolean {
  if (encodeCwdDirs.size === 0) return false
  const lexicalCwds = collectSessionTmpCwds(resolvedPath, encodeCwdDirs)
  const realpath = fs.realpathSync ?? defaultRealpath
  let realTarget: string
  try {
    realTarget = realpath(resolvedPath)
  } catch {
    // 目标尚不存在：词法命中则按词法放行（存在性检查后续接住）
    return lexicalCwds.length > 0
  }
  for (const cwd of lexicalCwds) {
    let realCwd: string
    try {
      realCwd = realpath(cwd)
    } catch {
      return true
    }
    if (isUnderSessionTmpRoot(realTarget, realCwd)) return true
  }
  if (lexicalCwds.length > 0) return false
  // 会话目录名可能按真实 cwd 编码（实测 macOS /var 形态：宿主 getcwd 已解符号链接）：
  // 词法候选为空时按真实目标反推候选 cwd 再对拍
  return collectSessionTmpCwds(realTarget, encodeCwdDirs)
    .some(cwd => isUnderSessionTmpRoot(realTarget, cwd))
}

/** 真实目标是否在同一 cwd 的 `.tmp` 子树内（目录自身形态也命中，供 is_dir 判定） */
function isUnderSessionTmpRoot(target: string, cwd: string): boolean {
  const tmpRoot = path.join(cwd, SESSION_PROJECT_TMP_SEGMENT)
  return target === tmpRoot || target.startsWith(tmpRoot + path.sep)
}

/** 词法对拍并返回命中的 cwd 候选（原生形态；realpath 复核按同一 cwd 的真实形态比对） */
function collectSessionTmpCwds(
  resolvedPath: string,
  encodeCwdDirs: ReadonlySet<string>,
): string[] {
  const sep = path.sep
  const normalized = resolvedPath.split(sep).join('/')
  const marker = `/${SESSION_PROJECT_TMP_SEGMENT}`
  const candidates = new Set<string>()
  // 候选切片为空串时跳过（fail-closed，S-7）：cwd='/'（打包态 Finder 启动异常形态）
  // 下 `/.tmp/...` 的边界切片产出空串，encodeCwd('') === '----' 与 encodeCwd('/') 同产物
  // ——目录集含 '----'（该形态会话目录或残留）时空串候选碰撞命中，放行文件系统根下的
  // `.tmp`。空串不构成合法会话项目根，跳过（与 D2a 打包态剔除 cwd 同立场）
  const addCandidate = (candidate: string): void => {
    if (candidate !== '') candidates.add(candidate)
  }
  let from = 0
  for (;;) {
    const i = normalized.indexOf(`${marker}/`, from)
    if (i === -1) break
    addCandidate(resolvedPath.slice(0, i))
    from = i + 1
  }
  // 目录自身形态 <cwd>/.tmp：让它进入白名单域拿到准确的 is_dir reason（而非 out_of_whitelist）
  if (normalized.endsWith(marker)) {
    addCandidate(resolvedPath.slice(0, resolvedPath.length - marker.length))
  }
  return [...candidates].filter(c => encodeCwdDirs.has(encodeCwd(c)))
}

/**
 * localFile:servable / localFile:read / localFile:open-in-browser 三条 IPC 通道的准入前缀
 * （读/预检/打开通道单独收窄）。
 *
 * 三条 IPC 的消费域 = session 存储树内产物子树 `<dataDir>/ext-sessions/<sessionId>/artifacts/`
 * （HtmlPreviewInline 挂载前 size 预检 + 源码态读取、useDetailPane 抽屉产物源码读取——全部
 * 调用链只消费产物路径）。与渲染范围协议 handler 的全量白名单（computeLocalFilePrefixes）分离：
 * 通道入参含模型消息文本承载的路径载荷（html-preview fence），全量白名单含 `<dataDir>` 整前缀
 * （含 pi agent 目录的 auth.json 等凭据文件），读通道复用全量白名单 = 渲染进程可直读数据目录
 * 内任意文件文本。存储树内非产物路径返回 `out_of_whitelist`，由调用方回落既有通道
 * （useDetailPane 的 cwd 通道 / 容器降级占位），不构成功能回退。
 *
 * **按现存会话枚举（session-store-layout-inversion 布局反转，定档候选 ①）**：产物子树以
 * sessionId 分区（`<root>/<sid>/artifacts/`），静态单前缀不再存在——每次准入现算 readdir
 * 存储树一级目录（先例 = ADR-0118 3d 的 encodeCwd 目录集，本地 fs µs 级），只对合法
 * sessionId 形态的一级目录产出其 artifacts 前缀（D7 树内遍历规约：非 sid 形态跳过）。
 * 枚举失败（缺目录 / 权限）→ 空集（准入从紧，不构成放行）：ENOENT 静默（存储树未建 = 无
 * 产物，常态），其余异常经 onError 旁路出声（与 collectSessionTmpEncodeCwdDirs 同一约定）。
 */
export function computeLocalFileReadPrefixes(
  dataDir: string,
  fs: SessionTmpDirFs = {},
  onError?: (err: unknown, dir: string) => void,
): string[] {
  const storeDir = getSessionStoreDir(dataDir)
  let entries: string[]
  try {
    entries = (fs.readdirSync ?? defaultReaddir)(storeDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') onError?.(err, storeDir)
    return []
  }
  const sep = path.sep
  return entries
    .filter(e => isPiSessionId(e))
    .map(sid => path.join(storeDir, sid, 'artifacts'))
    .map(p => (p.endsWith(sep) ? p : p + sep))
}

// ── local-file servable 预检谓词（chat-html-support §6.4 D4 子决策 / §6.9 D9）──────
// 内联预览容器 HtmlPreviewInline（经 deps probeArtifact?）挂载前经 `localFile:servable` IPC
// 预检（v16 唯一渲染范围）；协议 handler 与预检必须复用本模块的同一谓词——边缘路径（.. 穿越 /
// // 冗余斜杠 / %2e2e 编码遍历 / 含 % # 空格的文件名）上两份平行实现必然分叉。

/** 内部探测结果：比 IPC 出参多带规范化后的绝对路径（协议 handler 的 net.fetch 需要） */
export interface LocalFileProbeResult extends LocalFileServableResult {
  /** 规范化后的绝对路径；out_of_whitelist 短路返回空串（未进入文件系统面） */
  resolvedPath: string
}

/**
 * 探测用 fs 切面（缺省 node:fs；单测注入记录桩以断言「越界短路不触 fs」）。
 *
 * `statSync` 允许抛错（缺省实现 `throwIfNoEntry:false` 下「不存在」返回 undefined 不抛错，
 * 能抛出的即 EACCES / EIO / ENOTDIR 等真异常）；谓词统一捕获并交 `onError` 旁路。
 */
export interface LocalFileProbeFs {
  statSync?: (filePath: string) => { isDirectory(): boolean; size: number } | undefined
  /** 会话 `.tmp/` 准入的 realpath 复核（透传 isPathUnderSessionTmp；缺省 node:fs） */
  realpathSync?: (p: string) => string
  /**
   * 探测 / 读取异常旁路（EACCES / EIO 等读不到，非「不存在」）。
   *
   * 本模块是纯函数（无日志依赖），错误可见性由调用方注入：main 侧协议 handler 与
   * servable IPC 注入 `mainLogger.warn`（chat-html-support §6.4 D4 子决策③「诊断细分由
   * main 日志承载」）。`probeLocalFileServable` 的 stat 异常与 `readLocalFileContent`
   * 的读取异常共用本旁路（catch 不静默吞掉）。reason 枚举仍是设计定义的三值，非 ENOENT
   * 异常**就地映射**为 `not_found`（枚举内就近映射，不扩枚举）——UI 文案说「文件不存在」
   * 时，真实原因（errno + 路径）只在此旁路可见。
   */
  onError?: (err: unknown, filePath: string) => void
}

/**
 * URL pathname → 文件系统路径（协议 handler 入口专用）。
 *
 * 与 IPC 入口（probeLocalFileServable 直接收文件系统路径）的唯一差异是这一步：URL 路径段
 * 是百分号编码形态（renderer 侧按路径段编码后拼入），而 IPC 入参已是明文路径——对明文
 * 再解码会把文件名里的字面 `%` 吃掉（`report%20x.html` 变 `report x.html`）。
 * 解码异常（非法 % 序列）回退原文，交由白名单短路成 403，不向调用方抛异常。
 */
export function decodeLocalFileUrlPathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
  }
}

/** `~` 展开 + path.resolve 规范化（两条入口共用的规范化收尾） */
export function resolveLocalFilePath(rawPath: string): string {
  return path.resolve(expandLocalFilePath(rawPath))
}

/** 缺省探测：`throwIfNoEntry:false` 让「不存在」返回 undefined 而非抛错（存在性判定不靠异常）。
 *  EACCES / EIO 等真异常不在此吞掉——向上抛给 probeLocalFileServable 统一旁路 `onError`。 */
function defaultStat(filePath: string): { isDirectory(): boolean; size: number } | undefined {
  return fsStatSync(filePath, { throwIfNoEntry: false })
}

/**
 * 规范化后的绝对路径 → `net.fetch` 取文件用的 `file://` URL（协议 handler 专用；§6.4 D4 编码规格）。
 *
 * **必须是编码形态**：预检拿到的是解码后的明文路径，裸拼 `file://${resolvedPath}` 会被 URL
 * 解析吞掉 `#`（fragment 起点）/ `?`（query 起点）或错解码字面 `%`——`report#1.html` 裸拼后
 * `net.fetch` 实际取 `report`（§11 检查点 4 实测：`new URL('file:///tmp/dir/hash#1.html').pathname
 * === '/tmp/dir/hash'`）。`pathToFileURL` 按 file URL 规则逐段编码（`#`→`%23` / `%`→`%25` /
 * `?`→`%3F`），与 renderer 侧路径段编码 + handler 侧 `decodeURIComponent` 构成完整来回。
 */
export function buildLocalFileFetchUrl(resolvedPath: string): string {
  return pathToFileURL(resolvedPath).href
}

/**
 * servable 谓词：白名单成员资格（先行短路）→ 存在性 → 目录性。
 *
 * **检查顺序是安全性质**：词法越界路径（不含 `.tmp` 边界）一律返回 out_of_whitelist 且不触
 * stat/realpath——否则「越界不存在」与「越界存在」的响应差异会成为任意路径的存在性探测
 * 通道。含 `.tmp` 边界的路径需 realpath 核对会话目录名（会话目录名可能按真实 cwd 编码），
 * 响应仍统一为 out_of_whitelist。
 *
 * @param rawPath 绝对路径或 `~` 形态路径（IPC 入参）
 * @param allowedPrefixes computeLocalFilePrefixes 产出（已带 trailing path.sep）
 * @param fs 探测切面（缺省 node:fs）
 * @param sessionTmpDirs 会话项目 `.tmp/` 准入的 encodeCwd 目录集（可省——省略时仅静态前缀集裁决）
 */
export function probeLocalFileServable(
  rawPath: string,
  allowedPrefixes: readonly string[],
  fs: LocalFileProbeFs = {},
  sessionTmpDirs?: ReadonlySet<string>,
): LocalFileProbeResult {
  const resolvedPath = resolveLocalFilePath(rawPath)
  // 检查顺序是安全性质：静态前缀集与会话项目 .tmp 对拍都属白名单域（字符串运算 +
  // 白名单内路径的符号链接复核；词法越界路径不触 fs）——两关都过不去才短路
  // out_of_whitelist，不构成任意路径的存在性探测通道
  if (!isPathInAllowedPrefixes(resolvedPath, allowedPrefixes, fs)
    && !(sessionTmpDirs && isPathUnderSessionTmp(resolvedPath, sessionTmpDirs, fs))) {
    return { servable: false, reason: 'out_of_whitelist', resolvedPath: '' }
  }
  let stat: { isDirectory(): boolean; size: number } | undefined
  try {
    stat = (fs.statSync ?? defaultStat)(resolvedPath)
  } catch (err) {
    // 非 ENOENT 真异常（EACCES/EIO/ENOTDIR）：就地映射为 not_found（reason 三值枚举不扩），
    // 真因交 onError 旁路承载（§6.4 D4 子决策③），不静默吞掉
    fs.onError?.(err, resolvedPath)
    return { servable: false, reason: 'not_found', resolvedPath }
  }
  if (!stat) return { servable: false, reason: 'not_found', resolvedPath }
  if (stat.isDirectory()) return { servable: false, reason: 'is_dir', resolvedPath }
  return { servable: true, size: stat.size, resolvedPath }
}

/**
 * URL 入口规范化：百分号解码 + `~` 形态前导 `/` 归一（两条入口共享同一套规范化管线的入口段）。
 *
 * URL pathname 恒带前导 `/`（renderer `encodeLocalFilePath` 把任意形态规范化为单个前导
 * `/`，`~` 形态 → `/~...`），而 `expandLocalFilePath` 只认 `~` / `~/` 开头——不归一就会出现
 * 「IPC 预检（明文 `~/...`）说可服务、iframe URL 入口 403」的分叉，违反 §6.4 D4 子决策②
 * 「URL 入口与 IPC 入口共享同一套规范化管线（`~` 展开 + 解码 + resolve + 白名单判定）」。
 *
 * 只剥 `/~` / `/~/...` 的前导 `/`；绝对路径首 `/` 保留（`path.resolve` 依赖），其余原样交
 * 白名单短路。renderer 不展开 `~`（不知道 home），展开职责在主进程谓词。
 */
export function normalizeLocalFileUrlPathname(pathname: string): string {
  const decoded = decodeLocalFileUrlPathname(pathname)
  return decoded === '/~' || decoded.startsWith('/~/') ? decoded.slice(1) : decoded
}

/** 协议 handler 入口：URL pathname 走同一规范化管线后复用同一谓词（与 IPC 入口判定一致） */
export function probeLocalFileUrlPathname(
  pathname: string,
  allowedPrefixes: readonly string[],
  fs: LocalFileProbeFs = {},
  sessionTmpDirs?: ReadonlySet<string>,
): LocalFileProbeResult {
  return probeLocalFileServable(normalizeLocalFileUrlPathname(pathname), allowedPrefixes, fs, sessionTmpDirs)
}

// ── local-file 源码内容读取（chat-html-support §8.2 S3「切换『源码』看到 shiki 高亮」）──
// 产物目录 `<root>/<sessionId>/artifacts/` 在 session cwd 外（设计 §6.7 D7 自述「产物在
// cwd 外、在白名单内」），runtime `file.read` 的 cwd 守门（file-service.ts 越界抛
// `out_of_cwd`）对主要产物路径不可达——源码态需要一条与 servable 预检**同一谓词函数**的
// 读取通道。准入判定复用 probeLocalFileServable（白名单先行短路 → 存在性 → 目录性）；
// IPC 通道侧前缀集 = computeLocalFileReadPrefixes 的产物子树（非协议 handler 全量白名单
// ——通道入参含模型消息文本路径载荷，文本读侧限定在实际消费域）。读出的内容只经
// CodeBlock 文本插值渲染（禁 v-html），不构成脚本执行范围扩大。

/**
 * 源码态读取上限（与 runtime `file.read` 的 MAX_FILE_SIZE 同语义：1 MiB，超出截断）。
 * font:read-bytes 的 20MB 上限是另一通道的刻意放宽：字体文件天然大于源码/图片，
 * 且其准入是三关内容校验 + 凭据目录禁区；本通道 1MiB 语义不随之改变（font-system D10）。
 */
export const MAX_LOCAL_FILE_READ_BYTES = 1_048_576

/** 读取用 fs 切面（缺省 node:fs；单测注入桩） */
export interface LocalFileReadFs {
  readFileSync?: (filePath: string) => Uint8Array
  /** 会话 `.tmp/` 准入的 realpath 复核（透传 isPathUnderSessionTmp；缺省 node:fs） */
  realpathSync?: (p: string) => string
}

function defaultReadFile(filePath: string): Uint8Array {
  return fsReadFileSync(filePath)
}

/**
 * 读白名单内文件内容（源码态通道）。
 *
 * 谓词与 servable 预检 / 协议 handler 同源（probeLocalFileServable）——词法越界路径
 * 一律 `out_of_whitelist` 且不触 stat/realpath（检查顺序是安全性质，不构成存在性探测通道）。
 * 准入域由
 * 调用方传入的前缀集裁决：IPC 读通道传 computeLocalFileReadPrefixes 的产物子树（收窄范围），
 * 协议 handler 面如需全文读取才传 computeLocalFilePrefixes 全量白名单。
 *
 * @param rawPath 绝对路径或 `~` 形态路径（IPC 入参）
 * @param allowedPrefixes 准入前缀集（已带 trailing path.sep，见上方准入域说明）
 * @param fs 探测 / 读取切面（缺省 node:fs）
 * @param sessionTmpDirs 会话项目 `.tmp/` 准入的 encodeCwd 目录集（可省——省略时仅静态前缀集裁决）
 */
export function readLocalFileContent(
  rawPath: string,
  allowedPrefixes: readonly string[],
  fs: LocalFileProbeFs & LocalFileReadFs = {},
  sessionTmpDirs?: ReadonlySet<string>,
): LocalFileReadResult {
  const probe = probeLocalFileServable(rawPath, allowedPrefixes, fs, sessionTmpDirs)
  if (!probe.servable) return { ok: false, reason: probe.reason ?? 'not_found' }
  try {
    const buf = (fs.readFileSync ?? defaultReadFile)(probe.resolvedPath)
    const truncated = buf.byteLength > MAX_LOCAL_FILE_READ_BYTES
    const content = new TextDecoder().decode(buf.subarray(0, MAX_LOCAL_FILE_READ_BYTES))
    return { ok: true, content, truncated }
  } catch (err) {
    // 权限 / 读取异常降级为不可读，不让 IPC 边界抛错；真因经调用方注入的 onError
    // 旁路（main 日志承载，与探针同类异常同一通道，不静默吞掉）
    fs.onError?.(err, probe.resolvedPath)
    return { ok: false, reason: 'read_failed' }
  }
}

// ── local-file 系统浏览器打开（对话流 HTML 预览「在浏览器打开」一键入口）────────────

/**
 * 扩展名白名单：只有 HTML 文档允许交系统默认程序打开。
 *
 * 为什么需要这一关：`shell.openPath` 不是浏览器专用 API，OS 会按文件关联启动程序——
 * 白名单内若放过任意文件（产物子树里的 `.sh` / `.command` / `.app` 等），一个来自模型
 * 消息文本的路径载荷就能变成执行通道。扩展名白名单把语义锁死为「打开 HTML 文档」。
 */
export function isHtmlDocumentPath(filePath: string): boolean {
  return /\.html?$/i.test(filePath)
}

/**
 * 系统浏览器打开白名单内 HTML 文件（与源码读取同一 servable 谓词 + 扩展名白名单）。
 *
 * 判定顺序是安全性质：白名单成员资格先行短路（越界不触 fs，不构成存在性探测通道）→
 * 存在性 → 目录性 → **真实目标的扩展名白名单** → 委托系统打开器。`openPath` 由调用方
 * 注入（main 侧传 `shell.openPath`），单测可直接栅住返回值，不碰真实系统关联。
 *
 * 扩展名闸必须作用在 realpath 之后：白名单内（artifacts / 会话 .tmp）是 agent 可写域，
 * 一个 `report.html -> payload.command` 的同域链接能过期名闸把 OS 文件关联变成执行通道；
 * 对真实目标判扩展名并打开真实路径，同时消掉检查与打开之间的链接交换窗口。
 *
 * @param rawPath 绝对路径或 `~` 形态路径（IPC 入参）
 * @param allowedPrefixes 准入前缀集（与 `readLocalFileContent` 同一读通道域）
 * @param openPath 系统打开器（Electron `shell.openPath` 签名：返回空串 = 成功）
 * @param fs 探测切面（缺省 node:fs；`onError` 旁路承载打开失败真因）
 * @param sessionTmpDirs 会话项目 `.tmp/` 准入的 encodeCwd 目录集
 */
export async function openLocalFileInBrowser(
  rawPath: string,
  allowedPrefixes: readonly string[],
  openPath: (filePath: string) => Promise<string>,
  fs: LocalFileProbeFs = {},
  sessionTmpDirs?: ReadonlySet<string>,
): Promise<LocalFileOpenResult> {
  const probe = probeLocalFileServable(rawPath, allowedPrefixes, fs, sessionTmpDirs)
  if (!probe.servable) return { ok: false, reason: probe.reason ?? 'not_found' }
  let realPath: string
  try {
    realPath = (fs.realpathSync ?? defaultRealpath)(probe.resolvedPath)
  } catch (err) {
    // 探测已确认存在，realpath 失败属竞争（删除/权限）——不降级到词法路径打开，
    // 否则会绕过扩展名闸
    fs.onError?.(err, probe.resolvedPath)
    return { ok: false, reason: 'open_failed' }
  }
  if (!isHtmlDocumentPath(realPath)) return { ok: false, reason: 'unsupported_type' }
  let openError: string
  try {
    openError = await openPath(realPath)
  } catch (err) {
    fs.onError?.(err, realPath)
    return { ok: false, reason: 'open_failed' }
  }
  if (openError !== '') {
    // Electron 契约：openPath 成功返回空串，失败返回错误描述（不 reject）——真因落 main 日志
    fs.onError?.(new Error(openError), realPath)
    return { ok: false, reason: 'open_failed' }
  }
  return { ok: true }
}
