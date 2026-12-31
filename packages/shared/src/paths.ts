/**
 * 跨进程数据目录路径解析（main + runtime 共用，ADR-0009 隔离）。
 *
 * 单一真值源：所有 `~/.taiji` / `agent` 路径推导集中于此，
 * main 与 runtime 均 import 使用，禁止各自硬编码（实例隔离后路径可能是
 * `~/.taiji-dev`，硬编码会导致 dev/prod 实例互相串数据）。
 *
 * ADR-0009 隔离约束：taiji 数据目录（`~/.taiji/`）与 pi 自身的
 * 数据目录（`~/.pi/agent/`）完全隔离。本模块只解析 taiji 自己的目录，
 * getPiAgentDir 返回 `<dataDir>/agent`（taiji 内嵌的 pi agent 目录），
 * 不是系统 pi 的 `~/.pi/agent`。
 *
 * 目录结构（布局完整对齐 pi 0.84.x，唯一差异是根目录——pi 是 `~/.pi/`，
 * taiji 是 `<dataDir>`）：
 *   ~/.taiji/                        ← taiji 配置根目录（TAIJI_AGENT_DATA_DIR 可覆盖）
 *     config.json                    ← taiji 自身配置
 *     runtime.port                   ← runtime 监听端口文件
 *     extensions/                    ← 用户安装的 extension（local/git 副本 + discovery 扫描根）
 *     npm/                           ← npm 安装的 extension（node_modules 平铺布局）
 *     tmp/                           ← extension 安装临时目录（crash 恢复用）
 *     skills/                        ← skill 强制目录（ADR-0021）
 *     agents/                        ← agent 强制目录（ADR-0021）
 *     agent/                         ← pi 的 agent 目录（PI_CODING_AGENT_DIR，≙ ~/.pi/agent）
 *       models.json / settings.json / auth.json / disabled-packages.json
 *       config/providers.json        ← taiji 扩展域（pi 不扫描 agent/config/ 子目录）
 *       sessions/                    ← Session jsonl 文件
 *         <encodeCwd>/               ← pi 按 cwd 自动分子目录（默认布局）
 *     ext-sessions/                  ← session 存储树（全部 session 维度衍生数据，见 getSessionStoreDir）
 *       <sessionId>/
 *         attachments/  artifacts/  image-cache/  plugin-data.json
 *         canvases/<canvasId>/  background-tasks/  session-view.md
 *         btw/<ts>_<线sid>.jsonl(.meta.json)
 *         logs/{pi-<date>.jsonl(.N.gz), pi-crash-<date>.log, signal-forensics-<date>.jsonl}
 *         subagents/{sessions/, records/, model-switch/}
 *         workflow/runs/<runId>.jsonl  workflow/action-replies/<requestId>.json
 *         outbox.json
 *
 * 注意：extensions/npm/tmp 原在旧布局 agent/ 子树下，已迁出到 dataDir 根层（与 skills/agents 对齐）。
 *
 * 图片缓存路径（getImageCacheDir）为 C-state-05 债务新增面：
 * 纯校验+join 组合逻辑后续拆为无 node 依赖纯函数留 shared，env/homedir 路径（getDataDir 推导）
 * 迁 runtime/main 各自实现——收编时机随 C-state-05 白名单整体治理，不在本批。
 */
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

// html-cache 域目录名 SSOT（session 存储树域，remote-host-parity E9）：常量定义在
// constants（与 ARTIFACT_MAX_RESPONSE_BYTES 同族），本模块只 import——方向 constants ←
// paths 无环（constants 不回引本模块）。
import { HTML_CACHE_DOMAIN } from './constants'

// zcode 隔离会话库路径段单源（引擎写侧 / 宿主读侧的跨侧契约根，SDK 为已发布契约包、
// 不依赖 shared，方向 private → 已发布，同 extension-protocol 先例）：账本入账读 zcode
// 库时的路径段必须与引擎写侧同源，禁止本模块重写字面量。
import { ZCODE_ISOLATED_DB_SEGMENTS } from '@zhushanwen/subagent-engine-sdk'

// session 存储树公式本体在纯公式模块（零 env 读写）：本文件只保留 env 缺省形态
// （dataDir? 缺省 getDataDir()）供 runtime/main 消费；pi 子树只允许 import
// '@taiji/shared/session-store-paths'（dataDir 必传），见该模块头注释与 C-ext-31。
import {
  assertPiSessionId,
  getSessionBackgroundTasksDir as pureGetSessionBackgroundTasksDir,
  getSessionBtwDir as pureGetSessionBtwDir,
  getSessionCanvasesDir as pureGetSessionCanvasesDir,
  getSessionCommentsDir as pureGetSessionCommentsDir,
  getSessionLogsDir as pureGetSessionLogsDir,
  getSessionModelTiersPath as pureGetSessionModelTiersPath,
  getSessionOutboxPath as pureGetSessionOutboxPath,
  getSessionPluginDataPath as pureGetSessionPluginDataPath,
  getSessionStoreDir as pureGetSessionStoreDir,
  getSessionSubagentMessageDir as pureGetSessionSubagentMessageDir,
  getSessionSubagentModelSwitchDir as pureGetSessionSubagentModelSwitchDir,
  getSessionSubagentRecordsDir as pureGetSessionSubagentRecordsDir,
  getSessionSubagentSessionsDir as pureGetSessionSubagentSessionsDir,
  getSessionSubagentsDir as pureGetSessionSubagentsDir,
  getSessionViewPath as pureGetSessionViewPath,
  getSessionWorkflowActionRepliesDir as pureGetSessionWorkflowActionRepliesDir,
  getSessionWorkflowDir as pureGetSessionWorkflowDir,
  getSessionWorkflowRunsDir as pureGetSessionWorkflowRunsDir,
} from './session-store-paths'

/**
 * taiji 数据目录根名 SSOT（dev / prod 两形态）。
 *
 * 消费方：getDataDir 缺省（dev）、prod 值准入检查（prod）、main 侧两 resolver
 * （resolveDevDataDir / resolvePackagedDataDir 的 fallback 树根）与 main.ts 兜底字面量
 * ——全部经本常量推导，禁止各处手抄 '.taiji' / '.taiji-dev'（手抄漂移 = dev/prod
 * 实例互串数据）。
 */
export const DATA_DIR_ROOT_NAMES = {
  dev: '.taiji-dev',
  prod: '.taiji',
} as const

/**
 * 树内包含判定单点（`resolved === root || resolved.startsWith(root + sep)` 的词法判定，
 * sep 边界防前缀混淆——`~/.taijiish` 不是 `~/.taiji` 树内）。
 *
 * 入参 `resolved` 必须是 path.resolve 归一后的路径（resolve 消解 `..` 与重复分隔符，
 * 纯词法、不触 fs——env 泄漏威胁模型是路径值本身，symlink 越界不在面内）。
 *
 * casefold 不对称（有意，漏判代价不对称）：
 * - prod 值准入检查（assertNotLeakedProdDataDir）传 `{ casefold: true }`——大小写不敏感
 *   卷（macOS/Windows 默认）上 `~/.TAIJI` 类手滑变体词法在树外、磁盘实际命中 prod 目录，
 *   漏判即非 prod 进程写真实 prod 数据，从严误拦可接受（见该函数头注释）。
 * - main 两 resolver（resolveDev/PackagedDataDir）不 fold（缺省）——此处漏判方向的说明见
 *   packaged-data-dir.ts 的「大小写盲区」注释；opts 参数显式承载该不对称，不折中合并。
 */
export function isPathWithinTree(resolved: string, root: string, opts?: { casefold?: boolean }): boolean {
  const folded = opts?.casefold === true
  const a = folded ? resolved.toLowerCase() : resolved
  const b = folded ? root.toLowerCase() : root
  return a === b || a.startsWith(b + sep)
}

/**
 * prod 值准入检查（C-proc-26 第二支柱）：`TAIJI_AGENT_DATA_DIR` 指向 `~/.taiji` 树内的
 * 合法前提 = 进程声明自己是 prod 形态（`TAIJI_AGENT_PACKAGED === '1'`）。非 prod 进程
 * （dev/测试/裸跑/脚本）持有 prod 值 = env 泄漏或配置错误 → fail-fast。
 *
 * 与缺省反转互补：缺省反转管「env 未设」（裸跑落 ~/.taiji-dev），本检查管「env 被污染」
 * ——典型受害形态 = 绕过 vitest config 的测试执行器（bun test 等：globalSetup 的自动
 * 脱钩不在场）恰逢宿主 shell 泄漏 `TAIJI_AGENT_DATA_DIR=~/.taiji`，两层防线同时失守
 * 时数据目录被采信为 prod。检查挂在 getDataDir 唯一入口上，不依赖任何 config 被加载，
 * 任何 runner / 任何代码路径第一个 getDataDir() 调用即拦截。
 *
 * 合法 prod 消费链（全部带 PACKAGED=1，不受影响）：runtime 由 process-control 成对注入
 * （C-proc-26 入口断言保证）；打包 main 进程在 packaged 分支自置位。pi 子树（extension
 * bundle / 引擎子进程）不消费本函数——session 存储树公式经 '@taiji/shared/
 * session-store-paths' 纯函数族 + subagent-core resolveSessionStoreBase（env → 宿主
 * dataRoot 通道），本模块的 env 缺省形态进 pi bundle 会被机器门禁拦截（C-ext-31，
 * 2026-10-19 打包版 subagent 全灭事故：C-proc-09 剥 PACKAGED × 本检查组合在打包态
 * pi 进程内必抛）。
 *
 * 判定纯词法（path.resolve 消解 ../ 后经 isPathWithinTree 判定 + sep 边界），不触磁盘。
 * 树内包含判定双侧 casefold：大小写不敏感卷（macOS/Windows 默认）上 `~/.TAIJI`
 * 类手滑变体词法在树外、磁盘实际命中 prod 目录（stat dev+ino 同一物理文件），
 * 漏判即非 prod 进程写真实 prod 数据。Linux 大小写敏感卷上该路径本就是树外另一目录，
 * casefold 属 fail-fast 方向的从严误拦，错误消息自带恢复动作，可接受。
 */
function assertNotLeakedProdDataDir(env: NodeJS.ProcessEnv): void {
  const external = env.TAIJI_AGENT_DATA_DIR
  if (!external) return
  const resolved = resolve(external)
  const prodRoot = join(homedir(), DATA_DIR_ROOT_NAMES.prod)
  // 判定用小写副本（错误消息保留原大小写）：见函数头 casefold 注释
  const inProdTree = isPathWithinTree(resolved, prodRoot, { casefold: true })
  if (inProdTree && env.TAIJI_AGENT_PACKAGED !== '1') {
    throw new Error(
      `[getDataDir] blocked: TAIJI_AGENT_DATA_DIR=${resolved} resolves into the prod data dir` +
        ` (${prodRoot}) while this process is not packaged (TAIJI_AGENT_PACKAGED !== '1')` +
        ` — leaked env detected (C-proc-26 prod-admission guard).\n` +
        `  fix: unset TAIJI_AGENT_DATA_DIR, or point it under ~/.taiji-dev / a tmp dir` +
        ` (bare runs fall to the fail-safe default ~/.taiji-dev).\n` +
        `  if this IS the packaged app: the pin point must set TAIJI_AGENT_PACKAGED='1'` +
        ` alongside (apps/electron/main packaged branch / process-control spawn pair).`,
    )
  }
}

/**
 * taiji 数据根目录。
 * 读 TAIJI_AGENT_DATA_DIR 环境变量，缺省 `~/.taiji-dev`（缺省反转，fail-safe default：
 * prod 形态由入口显式固定——打包 main 用 resolvePackagedDataDir（~/.taiji 树）、
 * dev main 用 resolveDevDataDir（~/.taiji-dev 树）且 main→runtime spawn 成对注入
 * TAIJI_AGENT_PACKAGED + TAIJI_AGENT_DATA_DIR（runtime 入口有交叉断言兜底）；
 * 能走到本缺省的只有裸跑（手动 tsx / 验证脚本 / 探针），一律落 dev 树，
 * 结构性杜绝 dev 工具写 prod 数据目录）。非 PACKAGED 进程持有 prod 树值时
 * fail-fast（见 assertNotLeakedProdDataDir）。
 *
 * [HISTORICAL] 缺省反转（2026-09-23）：原缺省 `~/.taiji`（prod），裸跑 runtime
 * （`scripts/validate-runtime-bundle.sh` 与手动 `tsx packages/runtime/src/index.ts`）
 * 在 env 未设时整个进程跑在 prod 数据目录上——validate-runtime-bundle 每次深度
 * 验证都向 `~/.taiji` 写日志/runtime.port/crash log。反转后 prod 只能被
 * 「打包 main 显式固定」触达，缺省即安全。
 * [HISTORICAL] 准入检查（2026-09-23 第二批）：2026-09-22 bun test 事故（dev-0.10.4
 * 线，TROUBLESHOOTING #22）——bun test 把 vitest import 映射到 bun:test、不加载
 * vitest config，globalSetup 钉 env 与 fs-guard 双防线同时不在场，宿主泄漏的
 * `~/.taiji` 值被采信，测试垃圾写入真实附件区。缺省反转已消掉「env 未设」半边，
 * 本检查堵「env 被污染 + 防线不在场」的残余半边。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getDataDir(env: NodeJS.ProcessEnv = process.env): string {
  assertNotLeakedProdDataDir(env)
  // 空串视同未设（|| 非 ??）：与 resolveDev/PackagedDataDir 的「非空才算外部值」
  // 对齐——空串只可能来自宿主手滑 export，归缺省 dev 树是安全方向。
  return env.TAIJI_AGENT_DATA_DIR || join(homedir(), DATA_DIR_ROOT_NAMES.dev)
}

/**
 * taiji 内嵌的 pi agent 目录（PI_CODING_AGENT_DIR）。
 * 即 `<dataDir>/agent`（方案 B 布局对齐 pi；旧布局 pi/ 兄弟层已迁移退役），
 * **不是**系统 pi 的 `~/.pi/agent`（ADR-0009 隔离）。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getPiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), 'agent')
}

/**
 * pi session 文件目录（方案 B 新布局 `<dataDir>/agent/sessions`，dev-0.9.17 合并对齐；
 * 真实推导锚点 = runtime pi-paths.ts getSessionsDir：join(getPiAgentDir(), 'sessions')）。
 * session jsonl 落在其下的 `<encodeCwd>/` 子目录（pi 按 cwd 分目录），文件名形态
 * `<ISO时间戳>_<uuid>.jsonl`——跨进程消费方按目录递归扫描，不假设单层。
 *
 * main 进程不能 import runtime（包边界），孤儿判据反查等跨进程消费经本 SSOT 同构推导，
 * 禁止各进程手拼层级（曾因手拼多套一层 pi/ 前缀致判据恒空）。
 *
 * @param dataDir 可选数据根目录（测试注入）；缺省读 getDataDir()
 */
export function getPiSessionsDir(dataDir?: string): string {
  return join(dataDir ?? getDataDir(), 'agent', 'sessions')
}

/** pi 平台包运行文件版本缓存（引擎级目录，不进入 session 树）。 */
export function getPiRuntimeCacheDir(dataDir?: string, version?: string): string {
  // version 在 bundled 分发语义下 = 平台包版本（Taiji app 版本，可能带预发布标签）；
  // 允许 x.y.z 与 x.y.z-prerelease 两形态，避免预发布构建 app 无法定位缓存目录。
  if (version !== undefined && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('pi-version-invalid')
  return version === undefined
    ? join(dataDir ?? getDataDir(), 'runtime-cache')
    : join(dataDir ?? getDataDir(), 'runtime-cache', `pi-${version}`)
}

// 纯公式符号转发（公式本体在 session-store-paths.ts）：保持既有 import 路径
// （'@taiji/shared/paths'）的消费方零改动；pi 子树新消费请直接 import 纯模块。
export {
  encodeCwd,
  isPiSessionId,
  SESSION_STORE_DIR_SEGMENT,
} from './session-store-paths'

/**
 * 会话文件树段全集（pi 宿主四棵树段 + taiji session 存储树根段）。
 *
 * 除末位外是 pi 宿主树段（`<piAgentDir>/sessions|subagents|btw|archive`，布局权威 =
 * runtime pi-paths.ts 的 getSessionsDir / getSubagentSessionDir / getBtwSessionsRoot /
 * getArchiveDir，前三位对拍由机检逐位核对，改树名时同批更新）：
 *   sessions = 主会话树 / subagents = 子代理会话树（`<agentDir>/subagents/<encodeCwd>/sessions/`）
 *   / btw = btw 线会话树（`<agentDir>/btw/<encodeCwd>/<mainSid>/`）
 *   / archive = 归档根（session-archive D1——镜像 sessions 布局的压缩归档单元，
 *   staging 期含明文 .jsonl，消费方 isInsideSessionTrees 据此放行导出）。
 *
 * [session-store-layout-inversion] 终态口径：subagents / btw 两段现指旧布局残余读取面
 * （存量静置；新写入走 getSessionSubagentsDir / getSessionBtwDir 存储树函数族，见
 * runtime pi-paths.ts 同名函数的退役登记）——对拍保留仅作防树名漂移锚点。
 *
 * 末位 'ext-sessions' 是 taiji session 存储树根段——基址是 `<dataDir>`（不是
 * piAgentDir），与 getSessionStoreDir / SESSION_STORE_DIR_SEGMENT 同源，对拍机检核对
 * 两者字面量一致。**消费注意**：本数组混两种基址，逐段 join(piAgentDir, segment) 的
 * 消费方（如 main 侧 isInsideSessionTrees）对末位段会 join 出不存在的基址——按
 * 「pi 宿主树段」语义消费除末位外各段；需要存储树根时用 getSessionStoreDir 推导。
 *
 * main 进程不能 import runtime（包边界），树内包含判定（如会话 JSONL 导出的路径安全
 * 校验）等跨进程消费经本 SSOT 推导，禁止各进程自带树段字面量——与 getPiSessionsDir
 * 同款收敛（曾因手拼层级致跨进程判据漂移），runtime 改树名时唯一改点在本常量 +
 * 权威源两处，消费方零改。
 */
export const PI_SESSION_TREE_SEGMENTS = ['sessions', 'subagents', 'btw', 'archive', 'ext-sessions'] as const

// ── session 存储树（`<dataDir>/ext-sessions/`）────────────────────────────────
//
// 全部 session 维度衍生数据的统一落点：以 sessionId 分区、域目录在后
// （`<root>/<sessionId>/<domain>/`）。物理结构 = 生命周期结构——session 删除时
// 整树回收，新域接入零删除链改动。
//
// 树内布局（<root> = getSessionStoreDir()）：
//   <root>/<sessionId>/
//     attachments/  artifacts/  image-cache/  plugin-data.json
//     canvases/<canvasId>/  background-tasks/  session-view.md
//     btw/<ts>_<线sid>.jsonl(.meta.json)
//     logs/{pi-<date>.jsonl(.N.gz), pi-crash-<date>.log, signal-forensics-<date>.jsonl}
//     subagents/{sessions/, records/, model-switch/}
//     workflow/runs/<runId>.jsonl
//     outbox.json
//     history-index/turns.json
//
// 新域接入规约（两步）：① 树内新增 domain 目录；② session-store-paths.ts 新增一个
// 具名纯推导函数（join(getSessionStoreDir(dataDir), sessionId, '<domain>')）+ 本文件
// env 缺省包装——删除随整树回收自动覆盖，无需登记任何删除链清单。
//
// 公式本体（纯、dataDir 必传）在 './session-store-paths'；本节以下各函数是 env 缺省
// 形态包装（dataDir? 缺省 getDataDir()），仅 runtime/main 进程合法消费（pi 子树消费
// 纯模块，见 './session-store-paths' 头注释与 C-ext-31）。
//
// pi 宿主树（agent/sessions 等，会话 jsonl 本体与紧贴 sidecar）不在本树内——
// 见 PI_SESSION_TREE_SEGMENTS 与设计豁免清单。

/**
 * session 存储树根目录（`<dataDir>/ext-sessions/`）。
 *
 * 全部 session 维度衍生数据的统一落点（布局、新域接入规约见文件头「session 存储
 * 树」节注释）；与 pi 宿主树（`<dataDir>/agent/`）层级分离、语义可区分。
 *
 * @param dataDir 可选数据根目录（runtime/main 缺省读 getDataDir()；pi 子树禁止
 *   走本形态——import '@taiji/shared/session-store-paths' 并显式传 base）
 */
export function getSessionStoreDir(dataDir?: string): string {
  return pureGetSessionStoreDir(dataDir ?? getDataDir())
}

/**
 * 插件 KV 文件（`<root>/<sessionId>/plugin-data.json`，域 4）。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionPluginDataPath(sessionId: string, dataDir?: string): string {
  return pureGetSessionPluginDataPath(sessionId, dataDir ?? getDataDir())
}

/**
 * 画布目录（`<root>/<sessionId>/canvases/`，域 8，画布 id 1:N 子分区）。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionCanvasesDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionCanvasesDir(sessionId, dataDir ?? getDataDir())
}

/**
 * 评论存储目录（`<root>/<sessionId>/comments/`，域 12）。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionCommentsDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionCommentsDir(sessionId, dataDir ?? getDataDir())
}

/**
 * 后台任务登记目录（`<root>/<sessionId>/background-tasks/`，域 5）。
 *
 * base-tool-enhance 后台任务的 registry.json 与任务日志落点；extension 侧公式镜像
 * 与 shared 的一致性由对拍机检守护，镜像换根归 u-ext-tasks-views。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionBackgroundTasksDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionBackgroundTasksDir(sessionId, dataDir ?? getDataDir())
}

/**
 * 会话导出文件（`<root>/<sessionId>/session-view.md`，域 6）。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionViewPath(sessionId: string, dataDir?: string): string {
  return pureGetSessionViewPath(sessionId, dataDir ?? getDataDir())
}

/**
 * btw 线会话目录（`<root>/<mainSid>/btw/`，域 7）。
 *
 * @param sessionId 主会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionBtwDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionBtwDir(sessionId, dataDir ?? getDataDir())
}

/**
 * 会话日志目录（`<root>/<sessionId>/logs/`，域 11）。
 *
 * 带 sessionId 的日志（pi stdout tee / crash / signal-forensics）落点；全局日志
 * （无 sessionId）仍在 `<dataDir>/logs/`，不入树。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionLogsDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionLogsDir(sessionId, dataDir ?? getDataDir())
}

/**
 * 消息 outbox 文件（`<root>/<sessionId>/outbox.json`，域 13）。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionOutboxPath(sessionId: string, dataDir?: string): string {
  return pureGetSessionOutboxPath(sessionId, dataDir ?? getDataDir())
}

/**
 * subagent 记录目录（`<root>/<sessionId>/subagents/`，域 9）。
 *
 * @param sessionId 根会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionSubagentsDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionSubagentsDir(sessionId, dataDir ?? getDataDir())
}

/** 子代理会话 jsonl 目录（`<root>/<sessionId>/subagents/sessions/`）。 */
export function getSessionSubagentSessionsDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionSubagentSessionsDir(sessionId, dataDir ?? getDataDir())
}

/** 子代理 record 执行状态文件目录（`<root>/<sessionId>/subagents/records/`）。 */
export function getSessionSubagentRecordsDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionSubagentRecordsDir(sessionId, dataDir ?? getDataDir())
}

/** 模型切换交接信箱目录（`<root>/<sessionId>/subagents/model-switch/`）。 */
export function getSessionSubagentModelSwitchDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionSubagentModelSwitchDir(sessionId, dataDir ?? getDataDir())
}

/** 定向消息请求结果信箱目录（`<root>/<sessionId>/subagents/message/`，写后读、读后即删）。 */
export function getSessionSubagentMessageDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionSubagentMessageDir(sessionId, dataDir ?? getDataDir())
}

/**
 * workflow 运行状态目录（`<root>/<sessionId>/workflow/`，域 10）。
 *
 * @param sessionId 根会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionWorkflowDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionWorkflowDir(sessionId, dataDir ?? getDataDir())
}

/** workflow run 状态记录目录（`<root>/<sessionId>/workflow/runs/`）。 */
export function getSessionWorkflowRunsDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionWorkflowRunsDir(sessionId, dataDir ?? getDataDir())
}

/**
 * workflow 操作结果回执目录（`<root>/<sessionId>/workflow/action-replies/`）。
 *
 * @param sessionId 根会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionWorkflowActionRepliesDir(sessionId: string, dataDir?: string): string {
  return pureGetSessionWorkflowActionRepliesDir(sessionId, dataDir ?? getDataDir())
}

/**
 * 派发模型档位覆盖文件（`<root>/<sessionId>/model-tiers.json`，域 13）。
 *
 * @param sessionId 会话 id（同域校验，非法 throw）
 * @param dataDir   可选数据根目录（缺省读 getDataDir()，仅 runtime/main 合法）
 */
export function getSessionModelTiersPath(sessionId: string, dataDir?: string): string {
  return pureGetSessionModelTiersPath(sessionId, dataDir ?? getDataDir())
}

/**
 * 用户安装的 extension 目录（`<dataDir>/extensions`）。
 *
 * local/git 安装的 extension 副本存放于此；也是 discovery.json 可选目录的强制基址
 * （与 skill/agent 的 `<dataDir>/skills` 强制目录对齐，ADR-0021）。
 *
 * 注意：原在 `<piAgentDir>/extensions/`，已迁出到 dataDir 根层。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getExtensionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), 'extensions')
}

/**
 * npm 安装的 extension 目录（`<dataDir>/npm`）。
 *
 * extension 经 npm install 到此目录的 node_modules/ 下（平铺布局）。
 * settings.json.packages[] 的包名 → `<getNpmDir()>/node_modules/<pkgName>` 定位。
 *
 * 注意：原在 `<piAgentDir>/npm/`，已迁出到 dataDir 根层。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getNpmDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), 'npm')
}

/**
 * extension 安装临时目录（`<dataDir>/tmp`）。
 *
 * 多步安装流（installDir/installGit）的暂存区，crash 后由 cleanupOrphanedTempDirs 清理。
 *
 * 注意：原在 `<piAgentDir>/tmp/`，已随 extensions/npm 一起迁出到 dataDir 根层。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getTmpDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), 'tmp')
}

/**
 * 会话级图片附件目录（session 存储树域 1：`<root>/<sessionId>/attachments`）。
 *
 * write-session-image IPC 把粘贴的图片落到此目录（持久化，区别于 OS tmpdir 的自动清理）。
 * local-file:// 协议白名单放行整个 `<dataDir>` 前缀，让历史消息缩略图能加载。
 *
 * 纯函数无副作用——不创建目录（mkdir recursive 在 IPC handler 内做），仅做路径推导。
 *
 * **路径穿越防护**：sessionId 统一过 assertPiSessionId（与 runtime isPiSessionId 同域），
 * 非法 id throw——`../` 等载荷在 join 后会逃逸出 `<root>/<sessionId>/` 分区。
 *
 * @param sessionId 会话 id（决定子目录分区，须与 `isPiSessionId` 同域）
 * @param dataDir   可选数据根目录（测试注入）；缺省读 getDataDir()
 * @throws Error 当 sessionId 含路径分隔符、冒号、空串或首尾非字母数字
 */
export function getAttachmentsDir(sessionId: string, dataDir?: string): string {
  assertPiSessionId(sessionId)
  return join(getSessionStoreDir(dataDir), sessionId, 'attachments')
}

/**
 * 朗读（TTS）缓存目录（`<dataDir>/tts-cache/`，设计 .tmp/tech-design/ai-voice-tts.md §7.4）。
 *
 * 合成结果 WAV 落盘处（文件名 = 缓存键内容哈希），经既有 local-file:// 协议回 renderer
 * 播放——main 侧 local-file 白名单已含 `<dataDir>` 整树，本目录落其下即被放行。
 * 可重建缓存语义（删除 = 全部重新合成，无状态损失）；封顶常量 TTS_CACHE_MAX_FILES /
 * TTS_CACHE_MAX_BYTES 在 shared constants（双条件 FIFO）。
 *
 * @param dataDir 可选数据根目录（测试注入）；缺省读 getDataDir()
 */
export function getTtsCacheDir(dataDir?: string): string {
  return join(dataDir ?? getDataDir(), 'tts-cache')
}

/**
 * 默认会话目录（`<dataDir>/defaultSession/`，用户裁决 2026-10-22）。
 *
 * landing 目录选择弹层「默认会话」固定入口指向的目录——为用户提供一个免选目录、
 * 随手可开的常驻会话落点。全局目录（不属于任何 session，不入 ext-sessions 存储树）。
 *
 * runtime 启动时确保存在（用户裁决：与 `<dataDir>` 配置目录同一保障时机）；选择该目录
 * 不计入最近工作区（固定入口恒显，record 进 LRU 反而占名额）。
 *
 * @param dataDir 可选数据根目录（测试注入）；缺省读 getDataDir()
 */
export function getDefaultSessionDir(dataDir?: string): string {
  return join(dataDir ?? getDataDir(), 'defaultSession')
}

/**
 * 单 session 的图片缓存目录（session 存储树域 3：`<root>/<sessionId>/image-cache`）。
 *
 * [D6-⑨] 纯缓存语义（可随时丢弃、可幂等重建）；落盘执行方 = main 进程（IPC
 * IMAGE_CACHE_WRITE），级联/孤儿/软上限清理均为此目录下的文件系统级动作。
 * local-file:// 协议白名单放行整个 `<dataDir>` 前缀（apps/electron/main/utils/
 * local-file-prefixes.ts）。
 *
 * 路径穿越防护与 getAttachmentsDir 同款（assertPiSessionId 同域校验）；目录名即
 * sessionId，孤儿扫描据此反查 pi sessions 目录。
 *
 * @param sessionId 会话 id（子目录分区，须与 `isPiSessionId` 同域）
 * @param dataDir   可选数据根目录（测试注入）；缺省读 getDataDir()
 * @throws Error 当 sessionId 含路径分隔符、冒号、空串或首尾非字母数字
 */
export function getImageCacheDir(sessionId: string, dataDir?: string): string {
  assertPiSessionId(sessionId)
  return join(getSessionStoreDir(dataDir), sessionId, 'image-cache')
}

/**
 * 会话产物目录（session 存储树域 2：`<root>/<sessionId>/artifacts`，chat-html-support
 * §6.7 D7）。
 *
 * agent 生成的 HTML 产物默认写入此目录（capability 段每 turn 注入其绝对路径），目录在
 * local-file 白名单的既有成员 `<dataDir>` 前缀内——预览无需任何白名单改动。
 *
 * **路径穿越防护**：sessionId 统一过 assertPiSessionId（与 `isPiSessionId` 同域：
 * 首尾字母数字、中间允许 `[A-Za-z0-9._-]`、禁 `:`），非法 id throw——带冒号的虚拟
 * id（subagent 三段式）必拒。
 *
 * 跨包边界：extensions 侧不 import shared，以同公式镜像推导（system-prompt 包内
 * `SESSION_STORE_DIR_SEGMENT` + `SESSION_ARTIFACTS_DIR_SEGMENT` 与同域正则），两侧
 * 字面量一致性由 `scripts/check-artifact-dir-formula-sync.mjs` 对拍机检守护。
 *
 * 纯函数无副作用——不创建目录（创建由 write 工具落盘时承担），仅做路径推导。
 *
 * @param sessionId 会话 id（子目录分区，须与 `isPiSessionId` 同域；允许 `.` / `_`、禁 `:`）
 * @param dataDir   可选数据根目录（测试注入）；缺省读 getDataDir()
 * @throws Error 当 sessionId 含路径分隔符、冒号、空串或首尾非字母数字
 */
export function getSessionArtifactsDir(sessionId: string, dataDir?: string): string {
  assertPiSessionId(sessionId)
  return join(getSessionStoreDir(dataDir), sessionId, 'artifacts')
}

/**
 * 单 session 的 html 预览缓存目录（session 存储树域：`<root>/<sessionId>/html-cache`，
 * remote-host-parity E9/F11）。
 *
 * 桌面缓存拉取链路（本地+远程统一）把产物字节落盘处：renderer 经 WS `file.readBinary`
 * 拉产物 → IPC `artifact:cache-put`（main tmp+rename 原子写）→ main loopback 端点服务
 * 缓存副本给 sandbox iframe。纯缓存语义（可随时丢弃、可幂等重建，缓存格式变更 = 整目录
 * 丢弃重拉，无迁移脚本）；删会话随整树回收（ADR-0141），零新清理机制。
 *
 * 路径穿越防护与 getAttachmentsDir 同款（assertPiSessionId 同域校验）；目录名即
 * sessionId，会话删除链整树遍历据此覆盖本域。
 *
 * @param sessionId 会话 id（子目录分区，须与 `isPiSessionId` 同域）
 * @param dataDir   可选数据根目录（测试注入）；缺省读 getDataDir()
 * @throws Error 当 sessionId 含路径分隔符、冒号、空串或首尾非字母数字
 */
export function getSessionHtmlCacheDir(sessionId: string, dataDir?: string): string {
  assertPiSessionId(sessionId)
  return join(getSessionStoreDir(dataDir), sessionId, HTML_CACHE_DOMAIN)
}

/**
 * turn 边界索引文件（`<root>/<sessionId>/history-index/turns.json`，域 12，turn-boundary-index D1）。
 *
 * 历史读取的持久派生加速副本：只保存 user turn 边界 entryId 与字节范围，不含消息
 * 正文、永不回写主 JSONL（AX1：session JSONL 是唯一事实源，删除索引只损失速度）。
 * 维护（首次建索引 / stat 失效重建 / 追加续扫）由 runtime TurnIndexStore 承担；目录与
 * 文件随整树删除回收，tmp 残留（turns.json.tmp，固定名）读取侧忽略、清收随整树删除。
 * 主会话用主 sessionId，btw 线用线 sessionId。
 *
 * 纯函数无副作用——不创建目录（首次提交 turns.json 前的同步段内 mkdir），仅做路径推导。
 *
 * @param sessionId 会话 id（子目录分区，须与 `isPiSessionId` 同域）
 * @param dataDir   可选数据根目录（测试注入）；缺省读 getDataDir()
 * @throws Error 当 sessionId 含路径分隔符、冒号、空串或首尾非字母数字
 */
export function getSessionHistoryIndexFile(sessionId: string, dataDir?: string): string {
  assertPiSessionId(sessionId)
  return join(getSessionStoreDir(dataDir), sessionId, 'history-index', 'turns.json')
}

// ── run 目录运行态（crash-forensics D1/D3）────────────────────────────────────
// 【oe-audit C8】文件名族 SSOT：此前 'runtime-checkpoint.json' 等字面量在
// runtime-checkpoint.ts / main.ts / export-diagnostic-bundle.ts 三处独立定义
// （bundle 注释自认「三行常量跨文件显式对齐」）——漏改即 main 侧隔离与诊断导出
// 静默失配。收敛单点后，三消费方（runtime writer / main 残留隔离 / 诊断清单）共享。

/** run 目录名（`<dataDir>/run`）。 */
export const RUN_DIR_NAME = 'run'

/** main 存活 marker 文件名（D1 clean-exit marker：正常退出删除，残留 = unclean）。 */
export const RUN_MARKER_FILENAME = 'main-running.marker'

/** runtime checkpoint 主文件名（D3 权威路径 `<dataDir>/run/runtime-checkpoint.json`）。 */
export const RUN_CHECKPOINT_FILENAME = 'runtime-checkpoint.json'

/** checkpoint 失败现场文件名前缀（同域家族：`runtime-checkpoint-failed-<ts>.json`）。 */
export const RUN_CHECKPOINT_FAILED_PREFIX = 'runtime-checkpoint-failed-'

/** checkpoint 失败现场保留份数（D3 §5 清理声明：保留最近 3 份，新失败覆盖最旧）。 */
export const RUN_CHECKPOINT_FAILED_RETENTION = 3

/** run 目录运行态路径族（main.ts resolveRunStatePaths 的 shared 形态——诊断导出等 main 模块不能 import 入口模块）。 */
export function getRunStatePaths(dataDir: string): {
  runDir: string
  markerPath: string
  checkpointPath: string
} {
  const runDir = join(dataDir, RUN_DIR_NAME)
  return {
    runDir,
    markerPath: join(runDir, RUN_MARKER_FILENAME),
    checkpointPath: join(runDir, RUN_CHECKPOINT_FILENAME),
  }
}

// ── 用量账本与入账源（usage-ledger 设计「账本存储格式」+「入账源清单」）──────────

/**
 * 用量账本目录（`<dataDir>/usage-ledger/`）。
 *
 * 全局层跨会话持久目录，**不入 ADR-0141 session 存储树**（与 `logs/` 根同族：无 sessionId
 * 归属、生命周期不跟随任何会话）。选址理由 = 用户诉求本身：会话 JSONL 会被删除，而用量
 * 统计必须留下——落进 per-session 树就等于选了「删会话即删统计」。
 *
 * 目录内两文件（`ledger.jsonl` 追加行 + `cursors.json` 原子重写）的文件名常量归 runtime
 * 入账链路持有（shared 只承载路径推导）；「清除使用统计」= 整目录内两文件 unlink。
 *
 * 纯函数无副作用——不创建目录（首写前 mkdir recursive 在 runtime 侧做），仅做路径推导。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getUsageLedgerDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), 'usage-ledger')
}

/**
 * pi 引擎派发的 subagent 会话库目录（`<dataDir>/agent/subagents/`）。
 *
 * 布局 `<piAgentDir>/subagents/<encodeCwd(mainCwd)>/sessions/*.jsonl`，与主会话 JSONL
 * 同构（同一 pi 会话落盘格式）——账本入账复用同一提取器，只换扫描根。
 *
 * 与 runtime `pi-paths.ts` 的 `getSubagentSessionDir(mainCwd)` 分工不同：那个是**旧布局**
 * 残余读取面（按 mainCwd 编码目录，存量未迁移的 subagent 数据来源）；本函数只产根目录，
 * 由账本扫描侧自行枚举一层 encodeCwd 子目录（新布局反转后新会话落 ext-sessions 树，
 * 本目录里的是存量与引擎侧写入的存量形态）。
 *
 * 只读消费面（账本入账只扫不写）；目录不存在时调用方视为空源（不 fail——没装 pi 引擎
 * 的机器本来就没有这个目录）。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getSubagentSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getPiAgentDir(env), 'subagents')
}

/**
 * zcode 引擎隔离会话库路径（`<dataDir>/engines/zcode/session-db/db.sqlite`）。
 *
 * zcode 引擎的 token 消耗不落 pi 会话文件，只在它自己的库里（`turn_usage` / `tool_usage`
 * 两表）——账本要覆盖「zcode 引擎消耗」这一来源，只能读库。
 *
 * 路径段与引擎写侧同源（`@zhushanwen/subagent-engine-sdk` 的 `ZCODE_ISOLATED_DB_SEGMENTS`）：
 * 引擎 spawn env 的 `ZCODE_SESSION_DB_PATH`、handle.dbPath 与读取白名单集合都由那一个常量
 * 推导，本函数是宿主侧同源推导口——**禁止在这里重写字面量**，否则引擎升级布局时账本
 * 静默读到旧路径下的空库（统计缺一整类来源且无报错）。
 *
 * 消费方纪律：**只读打开**，绝不写（写会与 zcode 引擎竞争同一库）；库文件缺失/损坏时
 * 视为空源并计数（fail-visible，不让一个第三方库打崩整次入账）。
 *
 * @param env 可选 env 注入（测试用）；缺省读 process.env
 */
export function getZcodeSessionDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getDataDir(env), ...ZCODE_ISOLATED_DB_SEGMENTS)
}
