/**
 * 错误处理工具（D14 + D20 + D6）。
 *
 * - `toErrorMessage(e)`：统一 `e instanceof Error ? e.message : String(e)` 样板（D14，
 *   散落 57 处，含 `: e` 与 `: String(e)` 两种漂移）。
 * - `isEnoent(e)`：结构化 ENOENT 判定（D20，统一 `.code === 'ENOENT'` 与脆弱的
 *   `msg.includes('ENOENT')` 字符串匹配两种写法）。
 * - `isNotFound(e)`：tree handler 的「not found」嗅探（D6，统一 5 处
 *   `e.message.includes('not found')` 字符串匹配）。
 */

/**
 * 从任意 thrown 值提取可读的错误信息字符串。
 *
 * Error → `.message`；其它 → `String(value)`。替代散落的
 * `e instanceof Error ? e.message : String(e)` 样板。
 */
export function toErrorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 从任意 thrown 值提取业务错误码（检查式：仅当 `code` 是 string 时返回，否则 undefined）。
 *
 * 替代散落的 `(e as Error & { code?: string }).code` 裸断言（无运行时检查，非 string code
 * 会谎报类型穿透）与「先读 unknown 再 typeof 收窄」两步样板。调用方以返回值做差异化
 * 分派（如 MODEL_NOT_CONFIGURED / SESSION_NOT_FOUND 特判）或以 `?? 兜底码` 重映射。
 */
export function errorCodeOf(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined
  const code = (e as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/**
 * 判断错误是否为 ENOENT（文件/目录不存在）。
 *
 * 结构化判定 `code === 'ENOENT'`，替代脆弱的字符串包含匹配
 * `msg.includes('ENOENT')`。对非 Error 或无 code 字段的值返回 false。
 */
export function isEnoent(e: unknown): boolean {
  return typeof e === 'object' && e !== null
    && (e as NodeJS.ErrnoException).code === 'ENOENT'
}

/**
 * 判断错误是否为「not found」类（session-not-active 嗅探，D6）。
 *
 * 统一各处 `e instanceof Error && e.message.includes('not found')`
 * 字符串匹配。抛「not found」串表示 session 未激活，调用方据此降级回复。
 */
export function isNotFound(e: unknown): boolean {
  return e instanceof Error && e.message.includes('not found')
}

/**
 * 构造带 `.code` 属性的 Error（C10）。
 *
 * 统一此前两套写法：`Object.assign(new Error(msg), { code })`（rpc-client）
 * vs `(err as {}).code = code`（plugin-sandbox / session-data-store）。
 * code 可以是 string（'PERMISSION_DENIED' / RPC error code）或 number（JSON-RPC -32xxx）。
 */
export function errorWithCode(message: string, code: string | number): Error & { code: string | number } {
  const err = new Error(message) as Error & { code: string | number }
  err.code = code
  return err
}

/** session 创建/恢复/fork 时 model 未配置的错误码（前端据此引导用户去 Settings 配置） */
export const MODEL_NOT_CONFIGURED = 'MODEL_NOT_CONFIGURED'

/**
 * session 无活跃 pi 进程时的状态变更类 RPC 错误码（code-harden RT-4#4）。
 *
 * 触发点：switchModel / setThinkingLevel 落在回收或崩溃窗口（session 条目还在、pi 进程
 * 已不在进程表）。语义 = fail-fast 拒绝而非降级假成功：transport server.ts 的全局 catch
 * 透传 `.code` + `details.sessionId`（L4 增强，与 MODEL_NOT_CONFIGURED 同通路），前端展示
 * 错误消息，用户重开 session 后重试。恢复动作内嵌在错误消息（「重开后可重试」）。
 */
export const SESSION_NOT_ACTIVE = 'SESSION_NOT_ACTIVE'

/**
 * packaged 模式 builtin extensions staged 目录缺失（electron-build R3-S1）。
 * extension-resolver 的打包产物断链 fail-fast throw 携带此 code，供 facade
 * （session-service.getExtensionPaths）区分「不可降级」错误 rethrow 贯通 fail-fast
 * 与「可降级」意外错误维持降级，消息匹配不可靠（见 errorWithCode 用法约定）。
 */
export const BUILTIN_EXTENSIONS_MISSING = 'BUILTIN_EXTENSIONS_MISSING'

/** session 恢复时找不到磁盘 session 文件（pi 延迟写入窗口崩溃 / 文件被删） */
export const SESSION_NOT_FOUND = 'SESSION_NOT_FOUND'
/** session 恢复时 spawn pi / switchSession / initialize 失败 */
export const RESTORE_FAILED = 'RESTORE_FAILED'

/**
 * settings.json 损坏时拒绝启动 pi 会话的错误码（pi 会话启动门禁，用户终裁 fail-fast）。
 *
 * 触发点：ProcessManager.createSession（pi 进程 spawn 唯一入口）顶部经
 * getSettingsCorruption() 现查命中——损坏（原路径 JSON 非法/不可读，或已被隔离出
 * `.corrupt-*` 副本）时不允许启动任何新 pi 进程（会话创建/恢复/fork/崩溃自动重生/
 * 短命 pi 全部经此单点被拒）。已运行会话不经此入口，不受影响。
 *
 * 用户侧：消息含 settings.json 绝对路径 + `.corrupt-*` 副本路径（若有）+ 修复指引
 * 「修复或删除该文件后重试，无需重启」；transport 中央 catch 透传本 code 为 error
 * envelope（与 MODEL_NOT_CONFIGURED 同通路），renderer 经既有双语错误模板插值呈现。
 */
export const SETTINGS_CORRUPTED = 'settings_corrupted'

/**
 * 会话激活失败（无码错误的统一包装）。
 *
 * model-switch-live-provider-sync U2：停止态/回收态 session 的模型切换与档位设置先走
 * `ensureActive`（拉起或 join 引擎）——激活阶段抛出的**无码**错误统一包此码；
 * 既有语义码（SESSION_NOT_FOUND / MODEL_NOT_CONFIGURED / RESTORE_FAILED /
 * BUILTIN_EXTENSIONS_MISSING）一律**原样透传**（设计 §3.4 优先级规则：避免把「未配模型」
 * 「打包产物断链」误报成「会话无法恢复」）。
 */
export const SESSION_ACTIVATE_FAILED = 'SESSION_ACTIVATE_FAILED'

/**
 * pi 报 `Model not found` 且模型**不在** taiji 注册表（配置已被删/改名）。
 * 用户侧：「该模型已不存在，请重新选择」。
 */
export const MODEL_NOT_FOUND = 'MODEL_NOT_FOUND'

/**
 * pi 报 `Model not found`、模型**在**注册表内，但 provider **无凭据**。
 * 用户侧：「该 provider 未配置凭据，请到设置填写 API Key」。
 * 不重载既有 MODEL_NOT_CONFIGURED——后者含义是「session 未配默认模型」（引导去设置选默认模型）。
 */
export const PROVIDER_CREDENTIAL_MISSING = 'PROVIDER_CREDENTIAL_MISSING'

/**
 * pi 报 `Model not found`、模型在注册表、凭据齐备——即运行中进程的模型快照尚未同步（新会话
 * 启动时 provider-live-sync 一次性同步未覆盖该配置）**或**配置里含使 pi 拒载的坏内容
 * （两因不机器可分）。
 *
 * 用户侧 = **双因文案**：「若刚改过配置，请重开会话重试；若持续失败，请到设置页检查 provider 配置」
 * （设计 D11：不做 taiji 侧模型配置合法性判定，pi 自身 `getError()` 全文落运行日志作为机器证据）。
 */
export const ENGINE_MODEL_MISSING = 'ENGINE_MODEL_MISSING'

/**
 * pi 报 `Model not found`、模型是路由条目（taiji 注册表命中 = runtime 注入层磁盘派生可见）、
 * 且路由扩展已装载——即「运行中新建路由」窗口（D1 ③/D4 时点差）：runtime 目录注入是纯
 * 磁盘派生（立即可见），pi 进程在会话加载时才注册路由，本会话尚未注册。
 * 用户侧：「该模型路由在当前会话尚不可用，请新建会话后使用」（恢复路径 = 新建会话）。
 */
export const AGGREGATION_ROUTE_NOT_IN_SESSION = 'AGGREGATION_ROUTE_NOT_IN_SESSION'

/**
 * pi 报 `Model not found`、模型是路由条目、且路由扩展被禁用（D9 禁用态分型 ②）：禁用后
 * pi 会话进程不装载扩展、虚拟模型零注册，新会话同样不可用——指引必须指向「在扩展管理中
 * 启用」，不落「请新建会话」（该指引对禁用态形成循环）。
 */
export const AGGREGATION_EXTENSION_DISABLED = 'AGGREGATION_EXTENSION_DISABLED'

/**
 * pi 报 `Model not found`、模型属于 provider 实例（taiji 注册表命中 = 实例文件磁盘派生立即可见），
 * 且本会话的 pi 进程没有它——即「运行中新增实例」窗口（provider-instances 设计 K1 / 开关表 R11）：
 * 实例在会话加载时注册，已运行的会话保持工厂期快照，没有运行中检测通道。
 * 用户侧：「该实例在当前会话尚不可用，请新建会话后使用」。不并入 ENGINE_MODEL_MISSING：
 * 那条双因文案的「稍等重试」对本情形是错的——等到会话结束也不会可用。
 */
export const PROVIDER_INSTANCE_NOT_IN_SESSION = 'PROVIDER_INSTANCE_NOT_IN_SESSION'

/**
 * pi `set_model` RPC 的「模型未找到」错误文本前缀（pi 实装唯一可用判据，1.0.0 复核）。
 *
 * 权威源：`node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js`
 * case "set_model" 的 `return error(id, "set_model", `Model not found: ${provider}/${modelId}`)`；RpcClient 对
 * `success:false` 帧 `reject(new Error(res.error))`（`infra/pi/rpc-client.ts:624`）——即错误
 * **无 code 字段**，只能按文本前缀分类（分类结果再经 taiji 注册表/凭据两判，见 U2）。
 * pi 版本升级后此文本变更即分类失守，受 C-proc-08 探针检查（docs/pi-semantics.json PS-xx）。
 */
export const PI_MODEL_NOT_FOUND_PREFIX = 'Model not found:'

/**
 * pi RPC 命令超时错误（D3a pi 半死自愈：超时判别收敛为类型）。
 *
 * [arch] 定义在 utils（services/infra 共享中立层）：services 层（message-dispatcher）
 * 需要 instanceof 运行时值判别，若定义在 infra/pi/rpc-client 会构成 services→infra 的
 * 运行时值 import（runtime 三层规则禁止，见 runtime-layering.md）。rpc-client.ts
 * （infra）从这里 import 并 re-export，保持既有 import 路径兼容。
 */
export class RpcTimeoutError extends Error {
  constructor(
    /** 超时的 RPC 命令类型（如 'abort' / 'prompt'），诊断用 */
    public readonly commandType: string,
    /** 该命令配置的超时毫秒数，诊断用 */
    public readonly timeoutMs: number,
  ) {
    super(`RPC command "${commandType}" timed out after ${timeoutMs}ms`)
    this.name = 'RpcTimeoutError'
  }
}
