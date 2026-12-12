/**
 * provider 域落盘文件路径纯公式模块（零 env 读写、零进程假设、零 fs、零 node 内置
 * import——路径拼接用下方 joinPath 纯函数自实现；C-state-05：shared 是浏览器/runtime
 * 共享层，node:path 在浏览器被 vite externalize 成空对象，import 即运行时崩，W1a 同因）。
 *
 * 跨进程文件路径公式的唯一权威源（runtime 写侧 ↔ pi 子树读侧同源消费，
 * 参照 session-store-paths 先例）：
 *   - providers.json：`<agentDir>/config/providers.json`——taiji 扩展域配置
 *     （provider 级 quota/authMethod、modelStates、routes/scopedModels，pi 引擎零
 *     消费）。写侧 = runtime ProviderExtrasStore（经 pi-paths.getProviderExtrasPath
 *     消费本公式）；读侧 = provider-aggregation 扩展 config-store 与 subagent-core
 *     scoped-models。
 *   - quota-cache.json：`<dataDir>/quota-cache.json`——额度查询缓存。写侧 = runtime
 *     QuotaCache；读侧 = provider-aggregation 扩展 quota-cache-reader。
 *   - provider-instances.json：`<dataDir>/provider-instances.json`——provider 实例
 *     定义与凭据（同一内置 provider 多账号共存，provider-instances 设计）。写侧 =
 *     runtime ProviderInstancesStore（唯一写方，零 pi 文件写入不变量 R7/R8）；读侧 =
 *     provider-live-sync 扩展 catalog-bridge（工厂期注册实例 provider）。
 *   - remote-config/<domain>.json：`<dataDir>/remote-config/<domain>.json`——taiji 远程
 *     配置域缓存 envelope。写侧 = runtime remote-config-fetch（拉取器唯一写方）；读侧 =
 *     provider-live-sync 扩展（provider-model-metadata 域，附加段 provider 实例的模型源）。
 *
 * 为什么必须是纯模块（C-ext-31 同款约束）：pi 子树（extensions/、subagent-core）
 * 禁止 import '@taiji/shared/paths'（其 getDataDir 族内置 prod 数据目录值准入检查，
 * 打包态 pi 进程内必抛，check-pi-subtree-shared-imports.mjs 源码级拦截）。两类读侧
 * 进程与写侧进程互不可 import，路径公式若各自手抄就只能靠注释互指维护——历史上
 * 曾四处各自维护（providers.json 两侧 + quota-cache.json 两侧），一致性无任何机器
 * 信号，任一侧漂移即扩展静默读 absent、路由配置/额度快照静默失效。收敛到本模块
 * 后「同一函数」即一致性本体：两侧各传自己的基目录，公式漂移在结构上不可能。
 *
 * 本模块注释严禁逐字抄写 pi env 准入检查标记（bundler 保留注释时抄写即让合法
 * bundle 被误拦，标记清单见 scripts/lib/pi-env-admission-gate.mjs——
 * session-store-paths.ts 头注释同款红线）。
 *
 * 基目录来源（每进程自解析，不归本模块）：
 *   - runtime：getPiAgentDir() / getDataDir()（'@taiji/shared/paths'）
 *   - pi 子树：pi 官方 getAgentDir()（尊重 PI_CODING_AGENT_DIR；taiji 托管形态下
 *     runtime spawn 注入值即 `<dataDir>/agent`，quota-cache 侧基址取其 dirname，
 *     两侧同基址由 spawn env 契约保证）
 */
/** providers.json 文件名（taiji 扩展域配置，pi 引擎零消费）。 */
export const PROVIDERS_EXTRAS_FILENAME = 'providers.json'

/**
 * 零依赖路径拼接——node:path.join 在本模块输入域内的等价纯计算（shared 禁 node
 * 内置 import，见文件头）。
 *
 * 分隔符按基址内已有分隔符形态选择：win32 基址（盘符路径）必含 `\`，POSIX 基址
 * （homedir()/getDataDir()/getAgentDir() 族产出的系统目录）不含——POSIX 基址 → `/`
 * 拼接，win32 基址 → `\` 拼接，与 node:path.join 在两侧平台的标准输入下等值；基址
 * 已以分隔符收尾时不重复补。node:path.join 的 `..`/`.` 段解析在本模块无适用场景
 * （段全为字面常量）。入参须为非空目录基址（各公式函数的既有契约）。
 */
function joinPath(base: string, ...segments: string[]): string {
  const sep = base.includes('\\') ? '\\' : '/'
  const head = base.endsWith('/') || base.endsWith('\\') ? base : base + sep
  return head + segments.join(sep)
}

/**
 * providers.json 绝对路径：`<agentDir>/config/providers.json`。
 *
 * @param agentDir pi agent 目录（runtime 传 getPiAgentDir()，pi 子树传官方
 *   getAgentDir()，托管形态下两者同值）
 */
export function getProviderExtrasPath(agentDir: string): string {
  return joinPath(agentDir, 'config', PROVIDERS_EXTRAS_FILENAME)
}

/** quota-cache.json 文件名（额度查询缓存，写侧 runtime QuotaCache 原子写）。 */
export const QUOTA_CACHE_FILENAME = 'quota-cache.json'

/** provider-instances.json 文件名（provider 实例定义与凭据；明文 api key，读侧须 0600 形态落盘）。 */
export const PROVIDER_INSTANCES_FILENAME = 'provider-instances.json'

/**
 * quota-cache.json 绝对路径：`<dataDir>/quota-cache.json`。
 *
 * @param dataDir taiji 数据根目录（runtime 传 getDataDir()；pi 子树传
 *   dirname(getAgentDir())——托管形态 agentDir = `<dataDir>/agent`）
 */
export function getQuotaCachePath(dataDir: string): string {
  return joinPath(dataDir, QUOTA_CACHE_FILENAME)
}

/**
 * provider-instances.json 绝对路径：`<dataDir>/provider-instances.json`。
 *
 * @param dataDir taiji 数据根目录（runtime 传 getDataDir()；pi 子树传
 *   dirname(getAgentDir())——托管形态 agentDir = `<dataDir>/agent`；读侧入口判
 *   TAIJI_AGENT_DATA_DIR 缺失即零文件访问零注册，catalog-bridge 同型门）
 */
export function getProviderInstancesPath(dataDir: string): string {
  return joinPath(dataDir, PROVIDER_INSTANCES_FILENAME)
}

/** remote-config 域缓存目录名（runtime remote-config-fetch 落盘；pi 子树只读消费）。 */
export const REMOTE_CONFIG_DIRNAME = 'remote-config'

/**
 * taiji 远程配置域缓存绝对路径：`<dataDir>/remote-config/<domain>.json`。
 *
 * 写侧 = runtime remote-config-fetch（拉取器唯一写方，tmp+rename 落盘 envelope）；读侧 =
 * pi 子树按域只读（首个消费方 = provider-live-sync 读 provider-model-metadata 域，作为
 * 附加段 provider 实例的模型源之一）。envelope 内 `data` 字段的域形状与 guard 归各域自己，
 * 本公式只钉路径。
 *
 * @param dataDir taiji 数据根目录（runtime 传 getDataDir()；pi 子树传 TAIJI_AGENT_DATA_DIR）
 * @param domain 远程配置域名（文件名主体，如 `provider-model-metadata`）
 */
export function getRemoteConfigCachePath(dataDir: string, domain: string): string {
  return joinPath(dataDir, REMOTE_CONFIG_DIRNAME, `${domain}.json`)
}

/** session 存储树一级目录名（ADR-0141：session 维度衍生数据一律落
 * `<dataDir>/ext-sessions/<sessionId>/<domain>/`，与 shared session-store-paths
 * SESSION_STORE_DIR_SEGMENT 同字面镜像——一致性由
 * scripts/check-artifact-dir-formula-sync.mjs 对拍机检守护，域 11）。 */
export const SESSION_STORE_DIRNAME = 'ext-sessions'

/** 守望状态/结果/日志所在域名目录（session 树内 quota-watch 域）。 */
export const QUOTA_WATCH_DIRNAME = 'quota-watch'

/** watch.json 文件名（守望状态机当前状态，写方 = 扩展，tmp+rename 原子写）。 */
export const QUOTA_WATCH_STATE_FILENAME = 'watch.json'

/** result.json 文件名（守望 CLI 结果，唯一写方 = CLI 子进程，退出前 tmp+rename 写完）。 */
export const QUOTA_WATCH_RESULT_FILENAME = 'result.json'

/** watch.log 文件名（守望 CLI 的 stdout/stderr 追加落点）。 */
export const QUOTA_WATCH_LOG_FILENAME = 'watch.log'

/**
 * sessionId 同域校验（shared session-store-paths assertPiSessionId / base-tool-enhance
 * registry 镜像同款正则：首尾字母数字，中间允许 [A-Za-z0-9._-]，禁冒号——btw 虚拟 id
 * 必拒）。目录名即 sessionId，非法 id 会在 join 后逃逸出分区（路径穿越），统一在此
 * throw（fail-fast）。正则字面量四方一致性（shared session-store-paths / system-prompt
 * 镜像 / runtime pi-paths / 本模块）由对拍机检守护（域 11）。
 */
function assertPiSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) {
    throw new Error(`invalid sessionId (path traversal blocked): ${sessionId}`)
  }
}

/**
 * pi 会话 id 同域校验（布尔判定，与 assertPiSessionId 同正则、四方一致性由
 * check-artifact-dir-formula-sync.mjs 域 11 守护）。供发布态 universal 扩展
 * （如 @zhushanwen/pi-subagent-workflow）经 @zhushanwen/extension-protocol 消费，
 * 避免依赖 private 包 @taiji/shared 导致 npm 发布与独立安装失败。
 */
export function isPiSessionId(sessionId: string): boolean {
  try {
    assertPiSessionId(sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * 守望目录：`<dataDir>/ext-sessions/<sessionId>/quota-watch`。
 *
 * G13 显式取舍：session 存储树（AGENTS.md session 维度衍生数据布局）内域名目录，
 * 不是草案写的 `<dataDir>/quota-watch/<sessionId>/`——后者与「session 维度衍生数据
 * 一律落 session 树」约束冲突（删除会话 = 整树进废纸篓，终态记录随会话自动清理）。
 *
 * @param dataDir taiji 数据根目录（runtime 传 getDataDir()；pi 子树取
 *   TAIJI_AGENT_DATA_DIR，缺失时 PI_CODING_AGENT_DIR 剥最后一层）
 * @param sessionId 发起守望的会话（过同域校验，防路径穿越）
 */
export function getQuotaWatchDir(dataDir: string, sessionId: string): string {
  assertPiSessionId(sessionId)
  return joinPath(dataDir, SESSION_STORE_DIRNAME, sessionId, QUOTA_WATCH_DIRNAME)
}

/** watch.json 绝对路径（getQuotaWatchDir 下的状态文件，写方与读取方共用本公式）。 */
export function getQuotaWatchStatePath(dataDir: string, sessionId: string): string {
  return joinPath(getQuotaWatchDir(dataDir, sessionId), QUOTA_WATCH_STATE_FILENAME)
}

/** result.json 绝对路径（getQuotaWatchDir 下的结果文件，唯一写方 = 守望 CLI）。 */
export function getQuotaWatchResultPath(dataDir: string, sessionId: string): string {
  return joinPath(getQuotaWatchDir(dataDir, sessionId), QUOTA_WATCH_RESULT_FILENAME)
}

/** watch.log 绝对路径（getQuotaWatchDir 下的日志文件，写方 = CLI 的 stdout/stderr）。 */
export function getQuotaWatchLogPath(dataDir: string, sessionId: string): string {
  return joinPath(getQuotaWatchDir(dataDir, sessionId), QUOTA_WATCH_LOG_FILENAME)
}

/** 额度专属凭据文件形态（kind 取值词表；文件名段与 runtime QuotaService 拼接同字面量）。 */
export type QuotaSecretKind = 'apikey' | 'cookie'

/**
 * provider id 展示文法（单一权威源）：首字符字母数字，其余允许点/下划线/连字符。
 * 消费方 = 扩展侧 quota-watch command 的 isValidProviderId（文法 + 长度上界）——
 * 命令/工具显式入参的质量闸。本文法不承担路径安全职责（card-07-1：自定义 provider
 * id = 用户填的名称，空格/中文/下划线开头是合法在册 id，runtime 凭据四路径按基线
 * 放行；守卫与文法分离见 assertProviderId）。
 */
export const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** 路径危险形态的控制字符面（C0 + DEL：文件名非法，且换行会破日志/回执行）。 */
const PROVIDER_ID_CONTROL_CHARS = /[\u0000-\u001f\u007f]/
/** Windows 盘符前缀（`C:` 驱动器相对形态——win32 上 join 后逃逸出 secrets 分区）。 */
const PROVIDER_ID_WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/

/**
 * providerId 路径穿越守卫（card-07-1：只拒危险形态，不判展示文法）：providerId 直拼
 * 进凭据文件名（`<providerId>-<kind>.txt`），能逃逸出 secrets 分区的只有路径危险
 * 形态——含路径分隔符（`/`、`\`；POSIX 绝对路径与 UNC 皆含分隔符）、Windows 盘符
 * 前缀、`..` 段（分隔符已禁，段只可能整串）、控制字符、空串，统一在此 throw
 * （fail-fast）。展示文法违规（空格/中文/下划线开头等）穿越安全且基线行为可用，
 * 不在此拒绝——命令/工具入参的文法闸是扩展侧 isValidProviderId（PROVIDER_ID_PATTERN
 * + 长度上界），两道闸分工：路径侧防穿越、命令侧管文法。
 */
function assertProviderId(providerId: string): void {
  const traversalUnsafe =
    providerId === ''
    || PROVIDER_ID_CONTROL_CHARS.test(providerId)
    || providerId.includes('/')
    || providerId.includes('\\')
    || PROVIDER_ID_WINDOWS_DRIVE_PREFIX.test(providerId)
    || providerId === '..'
  if (traversalUnsafe) {
    throw new Error(`invalid providerId (path traversal blocked): ${providerId}`)
  }
}

/**
 * taiji 额度专属凭据文件绝对路径：`<dataDir>/secrets/<providerId>-<apikey 或 cookie>.txt`。
 *
 * 与 runtime QuotaService.getApiKeyPath/getCookiePath 的拼接同字面量（watch 扩展侧
 * 只读这些文件取额度专属凭据写进入参帧；写方 = runtime QuotaService.writeSecretFile，
 * 0600 落盘）。providerId 过路径穿越守卫（fail-fast；展示文法不在此判，见
 * assertProviderId）。
 *
 * @param dataDir taiji 数据根目录
 * @param providerId taiji provider id（非法形态直接抛）
 * @param kind 凭据形态（apikey = 额度专属 Key；cookie = 额度查询 Cookie）
 */
export function getQuotaSecretPath(dataDir: string, providerId: string, kind: QuotaSecretKind): string {
  assertProviderId(providerId)
  return joinPath(dataDir, 'secrets', `${providerId}-${kind}.txt`)
}
