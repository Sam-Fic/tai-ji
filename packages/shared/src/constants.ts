/**
 * Shared constants used by both runtime (Node.js) and renderer (Electron).
 * Single source of truth — import from here, never hardcode.
 */

/** Base port for the runtime WebSocket server */
// eslint-disable-next-line no-magic-numbers
export const BASE_PORT = 3210 as const

/** Port offset used in dev mode to avoid connecting to prod runtime */
// eslint-disable-next-line no-magic-numbers
export const DEV_PORT_OFFSET = 100 as const

/** Maximum valid port number */
// eslint-disable-next-line no-magic-numbers
export const MAX_PORT = 65535 as const

/** pi-subagents 扩展的 subagent 工具族名集合（识别 subagent 调用用，SSOT）。
 *  该扩展通过本集合内名字的 tool 执行子 agent，前端据此判定特殊渲染。
 *  拆分新名（tool-declaration-slimming D3）：subagent_start（委派）/ subagent_manage
 *  （list/cancel/close）/ subagent_message（message/fork-from）——三工具的 record
 *  都走 subagent-record 体系（start 派发 + manage 状态迁移 + message 续聊均触发
 *  record 失效信号），故同集合。
 *  旧名 'subagent' 保留（tool-declaration-slimming §4 影响面修正声明：历史会话
 *  toolCall 渲染依赖旧名在集——拆分前落盘的会话按旧名渲染 agentgraph 块）。
 *  刻意不含 'subagents' / 'subagent_batch'（批量派发 tool 新旧名——它跑的是 workflow
 *  run 不是 subagent record，见 WORKFLOW_TOOL_NAMES 注释）；两集合判定并存处
 *  （Block.vue isSubagent 分支在前）双收录会把批量块误路由进 subagent 分支。 */
export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'subagent',
  'subagent_start',
  'subagent_manage',
  'subagent_message',
])

/** pi-subagent-workflow 扩展的 workflow 族 tool 名集合（识别 workflow run 调用用，SSOT）。
 *  该扩展通过本集合内名字的 tool 执行 workflow run，event-interpreter 据此
 *  做 W18 record 失效兜底分类（entry_appended 主信号丢失时的双保险收敛）。
 *  拆分新名（tool-declaration-slimming D3）：workflow_run（启动）/ workflow_control
 *  （status/abort/resume）——两者执行的都是 workflow run 域（abort/resume 迁移
 *  record 状态，触发 record 失效信号），故同集合。
 *  旧名 'workflow' 保留（同上：历史会话 toolCall 渲染依赖）。
 *  'subagent_batch' = 批量派发入口（N 个独立任务一次派发，handler 转译 runWorkflow("batch")）：
 *  执行的是一次性 workflow run（record 快照为 workflow-record entry），故与 'workflow'
 *  同集合——单收录是零 runtime 改动的唯一全对解（D1 裁决：进 SUBAGENT 集合会误触发
 *  subagent-record 失效分支，双收录则两分支双打）。旧名 'subagents' 保留（历史会话
 *  toolCall 渲染依赖——工具出生（2026-09-16）至改名日落盘的会话按旧名渲染）。 */
export const WORKFLOW_TOOL_NAMES: ReadonlySet<string> = new Set([
  'workflow',
  'subagents',
  'subagent_batch',
  'workflow_run',
  'workflow_control',
])

/**
 * W16 [D4]：subagent 自描述持久化 entry 的 customType。
 *
 * 权威源 = @zhushanwen/subagent-core 的 SUBAGENT_RECORD_CUSTOM_TYPE
 * （execution/persistence/record-entry.ts；runtime 三个消费模块与壳写点均经
 * core barrel 消费，不经本文件）。本常量是 renderer（浏览器 bundle，不依赖
 * Node 侧 core 包）的镜像副本：等值由双侧字面量锁钉住——shared 侧
 * __tests__/constants.test.ts、core 侧 record-entry-collect.test.ts，任一侧
 * 改值即双侧红灯。
 */
export const SUBAGENT_RECORD_CUSTOM_TYPE = 'subagent-record'

/** pi 支持的 provider api 标识全集（前后端共享 SSOT）。
 *  runtime 的 applyTypeTranslation 改为透传后，前端 Select 必须直接发送此集合内的终值。
 *  注意：pi 不支持 ollama；ollama 的前端适配在 W4 处理，runtime 不做别名翻译。 */
export const PROVIDER_API_TYPES = ['anthropic-messages', 'openai-completions'] as const
export type ProviderApiType = (typeof PROVIDER_API_TYPES)[number]

/** pi 运行时实际支持的所有 api 终值（用于 runtime warn 校验）。
 *  = pi-ai KnownApi 10 值全集（W2 对齐 pi-assumption-remediation A-09，2026-08-20 现场核实）。
 *  锚点：pi 0.84.1 实装依赖内嵌 pi-ai 0.84.2
 *  `node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/types.d.ts:15`
 *  的 KnownApi 联合（与根 pi-ai 0.82.1 `node_modules/@earendil-works/pi-ai/dist/types.d.ts:14` 同集）。
 *  维护注：升级 pi / pi-ai 时 diff 上面锚点行并同步此处（顺序保持与 KnownApi 定义一致便于逐值对照），
 *  避免白名单再漂移——此前仅 3 值导致 7 种合法 api type 误报「pi 可能不支持」warn。
 *  比 PROVIDER_API_TYPES 多 8 值：前者是「前端可选」，本集合是「pi 认识」。 */
export const KNOWN_PI_API_TYPES: ReadonlySet<string> = new Set([
  'openai-completions',
  'mistral-conversations',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
  'bedrock-converse-stream',
  'google-generative-ai',
  'google-vertex',
  'pi-messages',
])

/** Environment variable prefixes allowed to pass to child processes */
export const ENV_WHITELIST_PREFIXES: readonly string[] = [
  'PATH', 'HOME', 'USER', 'LANG', 'TERM',
  // PI_ = pi 域 env 整域准入（PI_CODING_AGENT_DIR / PI_WORKFLOW_SCHEMA / PI_SUBAGENT_*
  // 身份链等，无凭据类成员——凭据在 <agentDir>/auth.json，不走 env）。目录权威值由
  // 派发链终态强制写入（主会话 = pi-rpc buildPiOutboundEnv；引擎链 = EngineClient
  // identityEnv L0 注入），本白名单只管 ambient 值能否随 spawn 链流转，双源时权威值
  // 恒胜（2026-10-23 裁决：taiji 派发的 pi 参数一切由 taiji 控制，独立安装 pi 不受影响）。
  'NODE_', 'NVM_', 'TAIJI_', 'XDG_', 'PI_',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'SYSTEMROOT', 'TEMP', 'TMP',
  // ambient 云凭证具体变量名（spec §7）：只加具体名不整前缀（AWS_/GOOGLE_ 整前缀会
  // 把用户生产 AWS 凭证暴露给所有 pi 子进程，最小暴露面）。GOOGLE_APPLICATION_CREDENTIALS
  // 是文件型自定义 ADC 路径（spec §7 点名，漏掉则自定义路径检测不到）。
  'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_PROFILE',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GCLOUD_PROJECT', 'CLOUDSDK_REGION',
  // taiji 附加段 provider 的环境变量凭据（G-extra 改造）：快照声明 envVars 的附加段
  // provider（现仅 OPENDESIGN_API_KEY）在 auth.json 存 `${VAR}` 模板，pi 请求期从进程
  // 环境解析——漏登记则 pi 子进程收不到值、模板展开失败（凭据缺失报错）。与 ambient
  // 云凭证同款具体名最小暴露面；新增附加段 provider 的 envVars 时同批追加。
  'OPENDESIGN_API_KEY',
]

/**
 * ambient 云凭证相关环境变量名（spec §7 / wave-env-check）。
 * 与 ENV_WHITELIST_PREFIXES 的追加名单一致，供 shell-env.ts 回写复用（避免两处维护漂移）：
 * GUI 启动时 LaunchServices 最小环境缺这些变量，登录 shell 有值时补齐。
 */
export const AMBIENT_ENV_NAMES: readonly string[] = [
  'GOOGLE_APPLICATION_CREDENTIALS', 'AWS_PROFILE',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GCLOUD_PROJECT', 'CLOUDSDK_REGION',
]

/** 系统提示词 replace.prompt 最大字符长度（argv 安全边界）。
 *  走 pi `--system-prompt` CLI → 进程 argv，Windows 命令行约 32k 上限，留安全边际。
 *  runtime ConfigService.setSystemPromptConfig 超限拒存；前端 UI 计数器/提示共用此值。 */
// eslint-disable-next-line no-magic-numbers
export const SYSTEM_PROMPT_MAX_LENGTH = 16000 as const

/**
 * rename-session 自定义标题提示词长度上限（Unicode 码点数，设计 rename-prompt-config）。
 * 三处消费：renderer 编辑器计数 / runtime setRenamePrompt 归一截断 / extension normalize
 * 防御截断。输入段自身另有 4000 码点截断（extension llm.ts），本上限约束的是配置面。
 */
// eslint-disable-next-line no-magic-numbers -- rename-prompt-config 设计标定上限，依据见上方 JSDoc
export const RENAME_INSTRUCTION_MAX_LENGTH = 2000 as const

/**
 * file.listDir 单层列举原始条目上限（remote-host-parity F4/E6，目录浏览器数据源）。
 *
 * 超限返回前 N 条并置 truncated:true（截断事实来自 runtime，不静默截断）；恰达上限且无
 * 剩余条目 truncated:false。目录浏览器逐级浏览形态下单屏条目远小于此值，2000 只防
 * 超大目录（vendor/构建产物）无上界传输。SSOT 在 shared（E6 契约单源），runtime 截断
 * 与前端提示共用此值。
 */
// eslint-disable-next-line no-magic-numbers -- remote-host-parity 设计标定上限，依据见上方 JSDoc
export const LIST_DIR_MAX_ENTRIES: number = 2000

/**
 * 图片附件相关上限（SSOT）。
 *
 * write-session-image IPC 校验单图大小用 SINGLE_MAX_BYTES（防超大输入撑爆内存/磁盘）。
 */
export const IMAGE_LIMITS = {
  /** 单图上限（write-session-image IPC 校验，base64 解码字节数 <= 此值才接受） */
  // eslint-disable-next-line no-magic-numbers
  SINGLE_MAX_BYTES: 20 * 1024 * 1024,
} as const

/**
 * WS 单条消息大小上限（runtime WebSocketServer maxPayload，超限连接被 close 1009）。
 *
 * 实施期校准依据（S1-W1 ⛔ 门，spec §3.3 D4）：最大合法单条消息是贴图通路
 * （session.writeImage / message.send 的 base64 图片数组，base64 膨胀 4/3）。
 * 实测贴图分布：粘贴截图典型 1-3MB PNG，P99.9 约 4-8MB；16MB 为绝对上限，
 * 约合 P99.9 的 2~4 倍余量（并非与 P99.9×2 做取小——min(8MB, 16MB)=8MB，
 * 与实际取值 16MB 矛盾，取小表述不成立）。注意边界：IMAGE_LIMITS.
 * SINGLE_MAX_BYTES（20MB 原图解码后）允许的单图 base64 化后约 26.7MB，超过
 * 16MB 传输上限——单图 >12MB 的原图会被本传输层上限先拒，属预期收紧（12MB ×
 * 4/3 = 16MB 恰为上限，贴图应压缩到 12MB 原图以内；若后续实测用户贴图 P99.9
 * 上移，调大此常量并同步复核贴图回归验收）。
 */
// eslint-disable-next-line no-magic-numbers
export const MAX_WS_PAYLOAD_BYTES: number = 16 * 1024 * 1024

/**
 * 单图**原图**安全上限（base64 化后仍不撞传输上限）。
 * = MAX_WS_PAYLOAD_BYTES / 4/3。壳层选图时用它做前置预检（超限直接显式失败，
 * 免得走完整个上传把连接撑到 close 1009，用户只看到断连）。
 */
// eslint-disable-next-line no-magic-numbers -- 4/3 = base64 编码膨胀率（协议事实，非可调参数）
export const IMAGE_RAW_SAFE_MAX_BYTES: number = (MAX_WS_PAYLOAD_BYTES * 3) / 4

/** 上一个常量的 MB 表述（错误文案与预检同源，避免两处各自换算） */
// eslint-disable-next-line no-magic-numbers -- 1024² = MiB 定义（展示单位换算，非可调参数）
export const IMAGE_RAW_SAFE_MAX_MB: number = IMAGE_RAW_SAFE_MAX_BYTES / 1024 / 1024

/**
 * file.readBinary / file.readBinaryIfChanged 的**原始字节**上限（remote-host-parity
 * F18/E14，runtime 侧判定，超限 → `too_large` 显式失败：不发超限帧、不截断、连接存活）。
 *
 * = IMAGE_RAW_SAFE_MAX_BYTES 扣 JSON 信封余量（D2 R7）：12582912 恰为 base64 膨胀后
 * 撞 MAX_WS_PAYLOAD_BYTES（16 MiB）的理论极限——reply 帧是 JSON 信封
 * `{type,payload:{path,sha256,size,base64}}`，path/sha256/size 字段与 JSON 结构本身还占
 * 几十字节到 KB 级（长路径），按理论极限发恰满帧会被信封字段顶破 → 连接 close 1009。
 * 扣 64 KiB 结构性余量（远大于信封开销、远小于载荷量级，不会误伤合法大图）。
 */
// eslint-disable-next-line no-magic-numbers -- 64 KiB = JSON 信封结构性余量（依据见上方 JSDoc，非可调参数）
export const FILE_READ_BINARY_MAX_BYTES: number = IMAGE_RAW_SAFE_MAX_BYTES - 64 * 1024

/**
 * 产物端点票据有效期（remote-host-parity F9）：WS 签发的 `artifact.ticket` 的懒过期
 * TTL——读时判定（`Date.now() > expiresAt` 即拒），无定时器无轮询（ADR-0097/0190：
 * 票据是凭据 TTL，不是任务级墙钟判死；撤销通道 = WS 断开 revokeConnection / 重签轮换 /
 * 进程重启全失效）。30 分钟覆盖单次预览会话，缩短会增加 iframe 重取频率，不改变安全面。
 */
// eslint-disable-next-line no-magic-numbers -- 30 × 60s = 30 分钟（凭据 TTL，非可调参数）
export const ARTIFACT_TICKET_TTL_MS: number = 30 * 60 * 1000

/**
 * 产物端点单响应字节上限（remote-host-parity F8）：stat 预判超限即 413 显式拒绝，
 * 不截断。同源取 MAX_WS_PAYLOAD_BYTES（16 MiB）——产物读取面（HTTP GET 单文件）与
 * WS 载荷面（base64 回传）共享同一传输大小标尺，两端上限漂移会让「HTTP 能读、WS 拉不动」
 * 的产物出现双标行为。
 */
export const ARTIFACT_MAX_RESPONSE_BYTES: number = MAX_WS_PAYLOAD_BYTES

/**
 * 客户端 html 预览缓存的会话树域名（remote-host-parity E9/F11）：桌面缓存拉取链路把产物
 * 字节落 `<client dataDir>/ext-sessions/<sid>/html-cache/<artifacts-rel-path>`，路径推导
 * SSOT = paths.ts `getSessionHtmlCacheDir`。字面量独立成常量供推导函数与 main 归属校验
 * 共用，防两侧字面量分叉。
 */
export const HTML_CACHE_DOMAIN = 'html-cache' as const

/**
 * ADR-0021 §2/§3 预设可选 skill/agent/extension 目录候选（UI 「可选目录」的固定来源）。
 *
 * SSOT：services/skill-dir-config.ts（buildDirConfigs 读取端）与 infra/pi/discovery-store.ts
 * （setSkillDirs/setAgentDirs 写入端）共同 import 此常量，消除本地副本漂移风险。
 *
 * 语义：用户可勾选启用/可拖排序；勾选的进 discovery.json 数组。强制目录
 * （~/.taiji/...）不在此列（UI 另行只读展示）。preset 成员豁免 existsSync 脏数据过滤
 * ——推荐候选语义，启用后即使此机器不存在也要保留（防 UI 消失回归）。
 *
 * [默认勾选] 全部 preset 成员默认勾选（DEFAULT_DISCOVERY_CONFIG，.agents 约定路径）：
 * 用户打开设置页即见已勾选态，无需手动配置。preset 即「默认启用集合」，新增成员时
 * 须同步评估 DEFAULT_DISCOVERY_CONFIG。
 *
 * [历史] 2026-09：移除 ~/.claude/skills / ~/.claude/agents 预设候选。原因：preset 成员
 * 恒在 UI 重挂（buildDirConfigs 未启用也会补回），导致用户「删除 claude 行」后重新出现、
 * 无法真正移除；且 claude 目录非本产品默认扫描范围。用户仍可手动「添加路径」加入。
 *
 * [历史] 2026-10：移除 ~/.pi/agent/skills 预设候选。原因：taiji 与 pi 数据隔离
 * （架构约定 #1 taiji/pi 数据隔离），taiji 不默认扫 pi 原生用户目录。用户仍可手动
 * 「添加路径」加入。
 */
export const PRESET_SKILL_DIRS = [
  '~/.agents/skills',
  '.agents/skills',
] as const

export const PRESET_AGENT_DIRS = [
  '~/.pi/agent/agents',
  '~/.agents/agents',
  '.agents/agents',
] as const

/**
 * extension 加载路径预设候选（镜像 skill/agent 的两套：P1 pi 原生 + P2 taiji）。
 *
 * P1 pi 原生扫描目录：
 *   - ~/.pi/agent/extensions（user 级，pi 默认全局扫描）
 *   - .pi/extensions（project 级，pi 默认项目扫描，受 trust 门控）
 *
 * P2 taiji 强制目录结构：
 *   - .taiji/extensions（project 级；user 级 ~/.taiji/extensions 是强制目录不在此列）
 *
 * 注意：extension 与 skill/agent 的目录语义不同——extension 是代码模块（注册 tool/hook/command），
 * 而非数据资源。discovery 目录顺序仅影响加载顺序（对 hook 链执行顺序有意义），不等于统一优先级。
 */
export const PRESET_EXTENSION_DIRS = [
  '~/.pi/agent/extensions',
  '.pi/extensions',
  '.taiji/extensions',
] as const

/**
 * preset 候选目录按路径形态拆成 discovery.json 两组：`.` 开头（含相对路径）→ projectPaths，
 * `~` 开头 → globalPaths；各自保持 presets 原序。
 *
 * DEFAULT_DISCOVERY_CONFIG 的唯一派生源——消除原先手写的第二份 preset 编码（成员/顺序
 * 逐项与 PRESET_*_DIRS 相同，仅按 project/global 分组），新增 preset 成员自动进默认勾选。
 */
function splitPresetDirs(presets: readonly string[]): { projectPaths: string[]; globalPaths: string[] } {
  return {
    projectPaths: presets.filter((p) => p.startsWith('.')),
    globalPaths: presets.filter((p) => p.startsWith('~')),
  }
}

/**
 * discovery.json 默认态（首启 / 文件缺失时的回落值）：全部 preset 目录默认勾选。
 *
 * 语义：skill/agent/extension 扫描目录打开设置即默认勾选（pi + taiji 相关路径），
 * 用户无需手动配置。对应产品默认：pi 原生目录（~/.pi/agent/*、.pi/*）+ taiji/agents
 * 惯例目录（.agents/*、.taiji/*）。claude 目录已移出预设（见 PRESET_SKILL_DIRS 注）。
 *
 * 消费方：discovery-store 的 DEFAULT_DISCOVERY（JsonStore ENOENT 回落）+ core mock fixture。
 * 数组内顺序 = preset 顺序（project/global 各自内部），与 buildDirConfigs 的展示序一致。
 */
export const DEFAULT_DISCOVERY_CONFIG = {
  skill: splitPresetDirs(PRESET_SKILL_DIRS),
  agent: splitPresetDirs(PRESET_AGENT_DIRS),
  extension: splitPresetDirs(PRESET_EXTENSION_DIRS),
} as const

/**
 * 插件通知防毒化限流参数（D7「限流与防毒化」，plugin-trust-hardening S3-W4）。
 *
 * 全部为可调常量：runtime 侧 NotifyRateLimiter 构造时接受覆盖
 * （默认取此处 SSOT 值），不写死在逻辑里。
 *
 * 默认值校准依据（实施期门实测，2026-08-17）：
 * - 唯一 builtin 插件 scheduler-manager 代码路径**零 notify 调用**，
 *   因此 notify 通道的参照实测值 = 0 条/s。
 * - 结论：正常插件通知是用户动作/turn 边界触发型，实测突发峰值 2 条/s；
 *   20 条/s 是失控水平（连续打满令牌桶）的 ~10 倍量级，作为默认值留足余量
 *   且不会误伤任何合法 builtin 行为。
 */
export const PLUGIN_NOTIFY_LIMITS = {
  /** notify 令牌桶速率（条/秒/插件，容量 = 速率，即可瞬时突发该数） */

  NOTIFY_RATE_PER_SEC: 20,
  /** 单条 notify message 上限（UTF-8 字节）。超出拒绝（INVALID_MESSAGE） */
  // eslint-disable-next-line no-magic-numbers
  NOTIFY_MESSAGE_MAX_BYTES: 8 * 1024,
} as const

/**
 * 引擎子进程 env 契约常量 SSOT（W12）。
 *
 * 消费形态：@zhushanwen/subagent-engine-sdk 的 src/env.ts 内联镜像本块（构建期生成物，
 * SDK 不得运行时 import @taiji/shared——F9：zsw 宿主链不可依赖 shared）；
 * 逐项相等由 .githooks/check_env_whitelist_sync.py 断言（漂移即红）。
 * 两处改动必须同批提交。
 */
export const ENGINE_ENV_PREFIXES: readonly string[] = [
  // L2 manifest 放行的保留前缀拒绝表：manifest envPrefixes 声明这些前缀 = 试图
  // 越过 L0/L1 基础设施面自配 TAIJI_ 族变量，一律拒绝 + warn（引擎基础设施键只经 L0 注入）
  'TAIJI_', 'TAIJI_AGENT_', 'TAIJI_SUBAGENT_',
]

export const ENGINE_ENV_DENY_LIST: readonly string[] = [
  // 出站 deny 清单。前两键与 spawn-env-contract.ts SPAWN_ENV_OUTBOUND_DENY_LIST 同成员
  // （引擎 spawn 面同样不得携带生命周期标志 / WS 令牌；此处单列因 SDK 不能 import shared）；
  // 其余为引擎面特有的 deny 项（见各条注释）。
  'TAIJI_AGENT_PACKAGED',
  'TAIJI_RUNTIME_TOKEN',
  // 凭证键：引擎凭据不跨进程（设计不变量 5），泄漏面与 WS 令牌同级
  'TAIJI_AGENT_API_KEY',
  // 「进程生命周期标志不出站」同族（env 名 SSOT = 下方 PRESET_FALLBACK_ENV_KEYS，
  // 此处按字面量镜像：guard 只提取引号条目，且本常量声明先于该对象）。模式回落事实是
  // runtime 直接 spawn 的那个 pi 的「本进程本次运行」事实；引擎一跳（主 pi → 引擎 CLI
  // → 子 agent pi）继承陈旧值会让子 agent pi 的 trace 扩展记一个从未发生的
  // presetFallback 假披露——故在引擎出站环节一律剥除。
  'TAIJI_PRESET_FALLBACK_FROM',
  'TAIJI_PRESET_FALLBACK_TO',
  // [connection-datasync-ssot §6.1] runtime 实例标识（env 名 SSOT = 下方 RUNTIME_ID_ENV，
  // 此处按字面量镜像，形态对齐上方 PRESET_FALLBACK 两键）：supervisor 每次 spawn 签发、
  // 只有 runtime 进程自身消费（auth 成功应答回传）。引擎一跳继承陈旧值 = 后代进程持有
  // 已死实例标识——生命周期标志族同害，引擎出站环节一并剥除。
  'TAIJI_RUNTIME_ID',
]

/**
 * 引擎启动 env 名 SSOT（W9 生成块挂载，impl-plan §2.9；与上方 W12 的 ENGINE_ENV_*
 * 生成块同文件、行区间互斥——串行边 W12→W9 保证）。
 *
 * 两个 env 名的写入方/读取方（跨包镜像登记，勿单独改动）：
 * - ROOTS（L1 引擎发现根，path.delimiter 分隔绝对路径列表）：写入 =
 *   packages/runtime/src/services/session/engine-roots.ts（本 SSOT import 消费）；
 *   读取 = core engine-discovery-roots.ts（parseEngineRootsEnv，W4 字面量）。
 * - NODE（引擎 node 执行器）：写入 =
 *   runtime engine-roots.ts（打包态注入 pi 子进程）；读取 = SDK
 *   src/node-executor.ts（字面量镜像——SDK 不得 import shared，F9 同上方 W12 块）。
 */
export const ENGINE_LAUNCH_ENV_KEYS = {
  ROOTS: 'TAIJI_AGENT_ENGINE_ROOTS',
  NODE: 'TAIJI_AGENT_ENGINE_NODE',
} as const

/**
 * taiji 设置页「子代理 → 加载路径」目录的 pi 注入 env 名 SSOT（agent-dir-bridge）。
 *
 * 写入方 = `packages/runtime/src/services/session/launch-params.ts`
 * `getDiscoveryAgentDirsSpawnEnv`（漏斗 ProcessManager.createSession 组装，六处 spawn
 * 一处生效，import 本常量消费）；读取方 = pi 壳
 * `extensions/universal/subagent-workflow/src/host/pi-host.ts`（extension 独立发布
 * 体系不依赖 @taiji/shared，按字面量镜像，单侧改名即静默断链）。对齐 ENGINE_ROOTS
 * 先例：runtime 侧 import 常量消费（非手抄）不入 cross-process-literals GROUPS
 * （该门禁只收「各侧同串手抄」形态），一致性由本 SSOT 注释 + 壳侧镜像注释双登记。
 *
 * 值形态 = JSON 数组 `[{"path":"<绝对路径>","scope":"global"|"project"}]`。
 * JSON 而非 path.delimiter 拼接：目录路径可含空格/冒号（用户自定义目录无字符约束），
 * 分隔符拼接有歧义；scope 供 pi 壳映射 user-discovery / project-discovery 两个遮蔽
 * 标签（global 低 / project 高，设置页「项目 > 全局」的 LWW 逆序映射）。runtime 侧
 * 已完成路径规范化（expandHome / 相对路径按 session cwd resolve / 存在性过滤 /
 * preset 成员剔除），pi 壳只做防御性解析。
 */
export const DISCOVERY_AGENT_DIRS_ENV = 'TAIJI_AGENT_DISCOVERY_AGENT_DIRS'

/**
 * 模式回落事实 env 名 SSOT（F1b，设计 `mode-system-composer-density`
 * §7.5 E4 的 trace 披露面）。
 *
 * 语义：restore / create / fork 解析模式时，sidecar 里的 presetId 定义不可得 → 本次已
 * 回落 `builtin:full` 启动。runtime 把这一「本进程本次运行」的事实经出站 env 传给 pi
 * 子进程，`@zhushanwen/pi-system-prompt-trace` 读取后写进 `taiji:system-prompt` entry
 * 的可选 `presetFallback` 字段——事后审计从 trace 即可得知「提示词为何变了」。
 *
 * 写入 = `packages/runtime/src/services/session/launch-params.ts` 的
 * `buildPresetFallbackEnv`（未回落时写空串**显式清除**，防白名单继承的父 env 陈旧值
 * 穿透造成假披露）；读取 = `extensions/taiji/system-prompt-trace/src/types.ts`
 * （extension 独立发布体系不依赖 @taiji/shared，按字面量镜像，单侧改名即静默断链）。
 * 出站路径 = runtime ProcessManager → RpcClient → buildPiOutboundEnv →
 * buildOutboundChildEnv（C-proc-09 出站契约构建器）。
 */
export const PRESET_FALLBACK_ENV_KEYS = {
  /** 原（悬空）模式 id——发生回落时有值，否则空串 */
  FROM: 'TAIJI_PRESET_FALLBACK_FROM',
  /** 回落目标模式 id（现行恒 builtin:full）——发生回落时有值，否则空串 */
  TO: 'TAIJI_PRESET_FALLBACK_TO',
} as const

/**
 * 前端 toast 并发上限（D7「限流与防毒化」）。
 *
 * 在列 toast 超过上限时新 toast 丢弃并计数（droppedCount），防止通知风暴刷屏。
 * 5 = 单屏可读的告警密度上限；与 runtime 侧 20/s 限流叠加构成两道独立防线。
 */
 
export const UI_TOAST_LIMITS = { MAX_IN_FLIGHT: 5 } as const

// ── 崩溃韧性共享契约（实施计划 u-foundation）──
// 本段是 DAG 根共享契约：u4a（出站检查）/ u4b（历史预算）/ u4c（读预检）/
// u5a/u5b（日志保留期）从这里取值，禁止各单元自写魔数。

/**
 * server→client 出站帧告警阈值（默认 8MB）[D3]。
 *
 * RPC reply 与 messageBus push 两种通路共用：序列化后超此值写 warn 日志
 * （消息类型、sessionId、字节数），**不截断**——哨兵定位：pi 上游自截（read/bash
 * 50KB/2000 行、图片 ≤16MB）一旦失效（新工具类型 / pi 升级 / MCP 外部工具大结果），
 * 告警先于截断暴露（D3「8MB 告警档的价值是哨兵」）。
 *
 * 校准依据（设计 D3 指定公式：**renderer 堆上限 × 安全系数 ÷ UTF-16 膨胀系数**）：
 * E3（9/9 崩溃报告）实证系统内存紧张时 renderer 可用堆余量仅几十 MB 量级；wire 帧
 * 是 UTF-8 JSON，parse 成 JS 字符串后按 UTF-16 驻留（约 2 倍膨胀）再叠加对象图开销。
 * 8MB = 截断档（OUTBOUND_FRAME_TRUNCATE_BYTES，32MB）的 1/4，取「尚未致命但已异常」
 * 的分界线，与 MAX_WS_PAYLOAD_BYTES（入站方向）并列构成传输大小标尺。
 */
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值非魔法数，校准依据见上方 JSDoc
export const OUTBOUND_FRAME_WARN_BYTES: number = 8 * 1024 * 1024

/**
 * plugin:event payload 入口上限（128KB，D5 F1-23 用户裁决 2026-10-24）。
 * plugin:event 走全局广播通路（不经 session push 双档检查），上限在 plugin.event RPC
 * 入口拒绝（PLUGIN_EVENT_PAYLOAD_TOO_LARGE）——C-comm-14 出站帧治理对该通路的防线。
 * 合法载荷（凭据状态/小通知）为 KB 量级，128KB 留足 2 个数量级余量。
 */
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值非魔法数，校准依据见上方 JSDoc
export const PLUGIN_EVENT_PAYLOAD_MAX_BYTES: number = 128 * 1024

/**
 * B7 ring 字节预算默认值（16MB/session，设计值——A9 已按设计值通过，维持 16MB，校准遗留 = 无）。
 * 条数上限（ring 1000 帧）之外补字节维度：大帧场景下字节才是主导维度。
 */
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值非魔法数，校准依据见上方 JSDoc（同 OUTBOUND_FRAME_* 范式）
export const RING_BUDGET_BYTES: number = 16 * 1024 * 1024

/**
 * server→client 出站帧截断阈值（默认 32MB）[D3]。
 *
 * 按通路分两种检查形态：reply 通路超限 → 替换为 `payload_too_large` 错误 envelope
 * （前端 pending 对 type:'error' 且 id 命中的 reply 走 reject，Promise 收尾不悬挂）；
 * push 通路超限 → publish 入口 **seq 分配前**「契约保持式截断」（消息类型不变，按
 * 帧内字段路径注册表把大字段替换为占位文案，ring 回放 / 重订阅拉到同一份截断版，
 * seq 连续性不被破坏），注册表 miss 或截断后仍超限 → seq 分配前整条丢弃（不占 seq
 * 不触发 gap）。
 *
 * 校准依据（同上公式：renderer 堆上限 × 安全系数 ÷ UTF-16 膨胀系数）：32MB 帧按
 * UTF-16 膨胀 + 对象图开销落到堆余量几十 MB 的 renderer 上即是 E3 型 OOM 的直接
 * 触发点，故为传输层硬上限。与 READ_PRECHECK_MAX_BYTES（D5）同值——「读入」与
 * 「传入」对 renderer 是同一内存后果，同一风险标尺。
 */
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值非魔法数，校准依据见上方 JSDoc
export const OUTBOUND_FRAME_TRUNCATE_BYTES: number = 32 * 1024 * 1024

/** notice.append 单条正文上限（64KB）：移动动作通知为短文案，超限显式拒绝而非截断。 */
// eslint-disable-next-line no-magic-numbers -- 通知入口容量上限，校准依据见上方 JSDoc
export const NOTICE_APPEND_TEXT_MAX_BYTES: number = 64 * 1024

/** notice.append details 序列化上限（16KB）：结构化动作补充不得挤占历史快照预算。 */
// eslint-disable-next-line no-magic-numbers -- 通知入口容量上限，校准依据见上方 JSDoc
export const NOTICE_APPEND_DETAILS_MAX_BYTES: number = 16 * 1024

/** notice.append 超限错误码（shared 登记；入口显式拒绝，不静默截断）。 */
export const NOTICE_APPEND_TOO_LARGE = 'notice_append_too_large' as const

/** notice.append 目标 session 尚未种子化：无权威日志可承载，禁止发布或回复成功。 */
export const NOTICE_APPEND_LOG_UNAVAILABLE = 'notice_append_log_unavailable' as const

/**
 * chat-log 快照 notice 段累计预算。复用出站告警档：为消息正文、inflight、fileChanges 与
 * reply envelope 留出到 32MB 截断档的余量；notice 独立裁剪，不改变消息事实。
 */
export const CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES: number = OUTBOUND_FRAME_WARN_BYTES

/**
 * runtime 全量读预检阈值（默认 32MB）[D5]。
 *
 * 全量读入口统一 statSync 大小预检：① getHistoryFromFilePath（含 subagent 历史
 * 消费方）② 离线尾读 fallback ③ findLastEntryField fallback ④ readSessionJsonlText
 * （Trace 视图）⑤ restore 附着 normalize ⑥ workflow record 事件流拉取
 * （workflow-run-events-reader，2026-10-02 增——record 含无上界 worker-log 行且信号
 * force 重新拉取放大读侧）。超限按调用方语义分档降级（逆序分块读 / oversize 标记 /
 * 跳过 normalize + warn），消除「读巨文件 → OOM」恶性循环。
 *
 * 校准依据：本机实测 session 历史文件最大 6MB（探针 P-hist-sizes，`du` 实测）、单
 * session tee 累计流量最大 198MB——32MB ≈ 历史文件实测最大值的 5 倍余量，正常流量
 * 永不触发（命中即防御纵深）；与 OUTBOUND_FRAME_TRUNCATE_BYTES 同值（同一风险标尺）；
 * D5 ②档「分块扩窗」的总读取量上限亦取此值。
 */
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值非魔法数，校准依据见上方 JSDoc
export const READ_PRECHECK_MAX_BYTES: number = 32 * 1024 * 1024

/**
 * 字节量纲换算基数（1MB = 1024×1024）：oversize 降级文案与体积展示、内存水位采样等
 * 字节→MB 换算的单一来源（结构收敛批单点化——此前 runtime 5 处本地常量 3 种字面量
 * 形态：trace-sync / restore-seeding / mem-pressure / subagent-extractor /
 * workflow-extractor）。
 */
// eslint-disable-next-line no-magic-numbers -- 字节量纲换算基数（1MB = 1024×1024），命名常量自解释
export const BYTES_PER_MB: number = 1024 * 1024

/**
 * session 历史加载双预算 [D4]。
 *
 * 语义：活跃 session 的 doGetHistory 与离线尾读合并为同一预算逻辑——按「最近
 * RECENT_TURNS turns 且总字节 ≤ MAX_BYTES」双条件截取，响应携带 truncated /
 * loadedTurns / totalTurnsEstimate。切分粒度：预算作用于 **turn 选择**，单 turn 内
 * entry 不切分（entry 原子性——切分会破坏 reducer 幂等与 parentId 链）；最近一个
 * turn 自身超预算时仍完整放行（保证对话可见性连续），极端 turn 由 D3 帧检查与
 * U7 累积态截断兜底。
 *
 * 校准依据：两值**对齐现有离线窗口**——runtime session-history.ts 的
 * DEFAULT_MAX_TURNS = 20 与 TAIL_WINDOW = max(256KB, maxTurns × 32KB) = 640KB
 * （20 × 32KB/turn，注释自证「留余量防长 tool_result 触发不必要 fallback 全量读」）
 * 逐值同源，预算化后活跃/离线两路径行为不回退。
 */
export const HISTORY_BUDGET = {
  /** 最近 turns 数（与 runtime session-history.ts DEFAULT_MAX_TURNS 对齐）。
   * 注：对象字面量属性值不触发 no-magic-numbers（规则默认 ignoreObjectRefs/属性位），
   * 此处无需 disable 指令——留着会被 reportUnusedDisableDirectives 判 warning。 */
  RECENT_TURNS: 20,
  /** 字节预算（640KB = 20 × 32KB/turn，对齐离线尾读 TAIL_WINDOW 现值） */
  // eslint-disable-next-line no-magic-numbers -- 对齐离线 TAIL_WINDOW=640KB 的设计预算
  MAX_BYTES: 640 * 1024,
} as const

/** 日志保留天数默认值（runtime infra/logger.ts DEFAULT_KEEP_DAYS 等价提升，
 *  main / runtime 清理扫描共用同一默认）。 */
// eslint-disable-next-line no-magic-numbers -- 对齐 runtime logger DEFAULT_KEEP_DAYS=7 现状
export const DEFAULT_LOG_KEEP_DAYS = 7 as const

/**
 * 读取日志保留天数：env `TAIJI_LOG_KEEP_DAYS` 覆盖 || 默认 7（DEFAULT_LOG_KEEP_DAYS）。
 *
 * [D6-⑦] 从 runtime infra/logger.ts:50-55 的模块级常量
 * `Number(process.env.TAIJI_LOG_KEEP_DAYS) || 7` **等价提升**为共享函数：main（每日
 * 清理定时器）与 runtime（initLogger 清理）两进程同调同一函数——既保留用户 env
 * 旋钮，也不出现两套值域漂移。语义与现状逐字等价：`Number(env)` 结果 falsy
 * （未设 / 空串 / '0' / 非数字 NaN）回退默认；负数 truthy 透传（现状即如此，
 * 等价提升不在函数内另加校验）。
 *
 * **默认参读 process.env：本文件被 renderer 大量 re-export，renderer 无参调用即
 * ReferenceError（浏览器无 process）——renderer 消费须显式传 env（如 `{}`）**；
 * main / runtime（Node 进程）走默认参。
 */
export function readLogKeepDays(env: Record<string, string | undefined> = process.env): number {
  return Number(env.TAIJI_LOG_KEEP_DAYS) || DEFAULT_LOG_KEEP_DAYS
}

// ── 滚动重启计划内退出码（crash-forensics-and-watchdog §3.3 D5 ④，u7c）──

/**
 * 朗读（TTS）上限与缓存封顶常量（设计 .tmp/tech-design/ai-voice-tts.md §7.6，SSOT）。
 *
 * 量化依据：中文约 4 字/秒 → MAX_SPEAK_CHARS（4000 字）≈ 17 分钟音频 ≈ 48MB WAV
 *（24kHz 16-bit mono = 48KB/s），即单次朗读的成本/体积上限与缓存单文件最坏体积；
 * 超限报 tts_text_too_long。缓存双条件 FIFO 封顶（文件数与总字节同时满足才停删）：
 * 只按文件数封顶时最坏 100 × 48MB ≈ 4.8GB 不可接受，字节条件才是真实磁盘上界
 *（512MB ≈ 典型文件 3–6MB 的百个容量、最坏 48MB 长文约 10 个）。
 */
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值（§7.6），校准依据见上方 JSDoc
export const MAX_SPEAK_CHARS = 4000 as const
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值（§7.6），校准依据见上方 JSDoc
export const TTS_CACHE_MAX_FILES = 100 as const
// eslint-disable-next-line no-magic-numbers -- 设计标定阈值（§7.6：512MB 磁盘上界），校准依据见上方 JSDoc
export const TTS_CACHE_MAX_BYTES: number = 512 * 1024 * 1024

/**
 * runtime 实例标识 env 名（connection-datasync-ssot §6.1，SSOT——main 写入方与 runtime
 * 读取方共用，禁字面量分叉）。
 *
 * 语义：supervisor 每次 spawn 与 issueRuntimeToken 同点签发的实例标识（randomBytes 8
 * 字节 hex），经本 env 注入 runtime 进程；runtime 在 WS auth 成功应答中回传自己的
 * runtimeId，renderer 连接控制器与目标快照（RuntimeTargetSnapshot）比对做实例核对。
 * 与 TAIJI_RUNTIME_TOKEN 同属「进程生命周期标志」族：出站剥除清单（spawn-env-contract
 * 的 SPAWN_ENV_OUTBOUND_DENY_LIST / 本文件 ENGINE_ENV_DENY_LIST）须一并登记该成员，
 * 漏登记则随 spawn 链泄漏到全部 pi 子进程 env。
 */
export const RUNTIME_ID_ENV = 'TAIJI_RUNTIME_ID' as const

// ── 窗口布局跨进程常量（issue #79：首启默认窗口宽度须落在窄窗阈值之上）──

/**
 * 窄窗口阈值（CSS px，即 DIP）：视口宽度不大于此值时侧栏被视口强制收起
 * （renderer useNarrowWindowCollapse 的 matchMedia max-width；demo Workbench.vue
 * narrowMq 同值，DESIGN.md 的窄窗降级布局按此断点编写）。
 *
 * 单一来源：main 进程与渲染层分处两个进程，窄窗判定（渲染层）与首启默认窗口宽度下限
 * （main，DEFAULT_MIN_WINDOW_WIDTH_PX）必须同读一个数——两个数字各自成立时无人对
 * 两者的关系负责，首启会直接落进强制收起态（#79）。消费方禁另写字面量。
 */
export const NARROW_WINDOW_MAX_WIDTH_PX = 960

/**
 * 窄窗口阈值之上的默认宽度余量（px）。默认宽度恰压在阈值上时，Windows 125%/150%
 * 缩放下逻辑像素与物理像素的换算有舍入（推断，未真机核实），渲染层量到的视口宽
 * 可能落回阈值以内；40 同时让默认宽度与 e2e 启动器的安全视口宽 1000 取同一个数。
 */
const NARROW_WINDOW_FLOOR_MARGIN_PX = 40

/**
 * 首启默认窗口宽度下限（px）= 窄窗口阈值 + 余量。
 *
 * 约束：没有用户历史时由应用给出的窗口尺寸必须落在完整形态（侧栏展开）。首启尺寸
 * 会在关窗时写进 window-state.json，成为从不调窗用户的长期尺寸；下限不高于阈值时
 * 这些用户每次启动都是强制收起态，而窄窗内的展开按钮不生效（#79）。
 * 不变量「下限 > 阈值」由 __tests__/constants.test.ts 守卫。唯一消费方 = main
 * window-state.ts defaultSizeFor；恢复路径下限与 BrowserWindow minWidth 不用此值。
 */
export const DEFAULT_MIN_WINDOW_WIDTH_PX = NARROW_WINDOW_MAX_WIDTH_PX + NARROW_WINDOW_FLOOR_MARGIN_PX

/**
 * holder 进程生命周期 env 名族（SSOT——main 写入方与 holder/runtime 读取方共用，禁字面量
 * 分叉，同 RUNTIME_ID_ENV 纪律）。同一函数体内混用 import 常量与字面量 = 双标准（曾有
 * 四键全字面量散布，grep shared 零命中）。
 *
 * - PI_HOLDER_SOCKET_ENV：main → runtime/holder 的 holder socket 地址；runtime/holder
 *   以其在场判定 holder 模式（stdin EOF 生命线 / spawn 路由）。
 * - APP_VERSION_ENV / PI_BINARY_SHA256_ENV：main spawn holder 时注入的身份数据，holder
 *   attach 握手与渡口 expected 比对用。
 * - MAIN_PID_ENV：main pid，holder 侧 main 死亡收终的归属校验输入。
 * - HOLDER_BUFFER_MAX_BYTES_ENV：holder 单实例 stdout 缓冲上限旋钮（64 MiB 缺省）。带
 *   TAIJI_ 前缀是硬性要求——main spawn holder 经 buildOutboundChildEnv 出站白名单，非
 *   TAIJI_ 前缀键被剥除，旋钮在产品 spawn 链不可达（只剩探针直 spawn 生效）。
 */
export const PI_HOLDER_SOCKET_ENV = 'TAIJI_PI_HOLDER_SOCKET' as const
export const APP_VERSION_ENV = 'TAIJI_APP_VERSION' as const
export const PI_BINARY_SHA256_ENV = 'TAIJI_PI_BINARY_SHA256' as const
export const MAIN_PID_ENV = 'TAIJI_MAIN_PID' as const
export const HOLDER_BUFFER_MAX_BYTES_ENV = 'TAIJI_HOLDER_BUFFER_MAX_BYTES' as const
