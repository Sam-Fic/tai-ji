// src/env.ts
//
// 引擎子进程 env 契约（W12，impl-plan §2.12 / 设计 §3.5.1 D7）。
//
// F9：buildOutboundChildEnv 在 @taiji/shared，而 SDK 的消费方（zsw 宿主、引擎
// CLI 包）不可依赖 shared——SDK 是跨宿主 SSOT，故本文件自持全部常量与构建器，
// 不 import @taiji/shared。
//
// 基座常量单源：下方 ENGINE_ENV_PREFIXES / ENGINE_ENV_DENY_LIST 是
// packages/shared/src/constants.ts 同名 SSOT 的构建期生成物（逐项相等由
// .githooks/check_env_whitelist_sync.py 断言）；改动必须两处同批提交。

import { getLogger } from "./logger.ts";

const logger = getLogger("engine-sdk/env");

// ─────────────────────────────────────────────────────────────────────────────
// 基座常量（@generated 镜像：packages/shared/src/constants.ts ENGINE_ENV_* SSOT）
// ─────────────────────────────────────────────────────────────────────────────

/** L2 manifest 放行的保留前缀拒绝表（镜像 shared SSOT，勿单独改动）。 */
export const ENGINE_ENV_PREFIXES: readonly string[] = [
  'TAIJI_', 'TAIJI_AGENT_', 'TAIJI_SUBAGENT_',
];

/** L1 deny + 显式剥除键集（镜像 shared SSOT，勿单独改动）。 */
export const ENGINE_ENV_DENY_LIST: readonly string[] = [
  'TAIJI_AGENT_PACKAGED',
  'TAIJI_RUNTIME_TOKEN',
  'TAIJI_AGENT_API_KEY',
  // 预设回落事实（env 名 SSOT = shared PRESET_FALLBACK_ENV_KEYS）：「本进程本次运行」
  // 事实只对 runtime 直接 spawn 的 pi 成立，引擎一跳继承会造成子 agent pi 假披露
  'TAIJI_PRESET_FALLBACK_FROM',
  'TAIJI_PRESET_FALLBACK_TO',
  // runtime 实例标识（connection-datasync-ssot §6.1，env 名 SSOT = shared
  // RUNTIME_ID_ENV）：supervisor 每次 spawn 签发的生命周期标志，只有 runtime 自身
  // 消费；引擎一跳继承陈旧值 = 后代进程持有已死实例标识，出站剥除
  'TAIJI_RUNTIME_ID',
];

// ─────────────────────────────────────────────────────────────────────────────
// L0 基础设施键（core 过滤之后显式注入，不受放行/剥除约束）
// ─────────────────────────────────────────────────────────────────────────────

/** L0 注入的全部基础设施键（检查断言：与 ENGINE_ENV_DENY_LIST 交集 = ∅）。 */
export const ENGINE_ENV_L0_INFRA_KEYS: readonly string[] = [
  'TAIJI_AGENT_DATA_DIR',
  'TAIJI_AGENT_ENGINE_NODE',
  'ELECTRON_RUN_AS_NODE',
  'TAIJI_AGENT_SUBAGENT',
  // [M3] control 两键（键名 SSOT = src/control-env.ts）：runtime 注入主 pi 与引擎的
  // L0 基础设施键，嵌套 task pi 经引擎出站 env 继承同值。刻意不进 ENGINE_ENV_DENY_LIST：
  // 引擎/嵌套 extension 是合法读者（transport 选择谓词 + engine_open 归属键）。
  'TAIJI_SUBAGENT_CONTROL_SOCKET',
  'TAIJI_SUBAGENT_CONTROL_MAIN_SESSION_ID',
  // [pi-invocation 锚定] runtime 注入的锚定 pi 可执行文件完整路径（findPiExecutable
  // 产物——runtime-cache/<PI_VERSION>/pi-darwin-arm64）。引擎 pi-invocation 分支 3
  // 优先消费，杜绝 PATH 兜底解析到用户全局 pi（任意版本/任意宿主形态）——2026-12-07
  // 事故：nvm 全局 pi 1.1.0（Node 宿主）加载 staged network-proxy 的 undici 顶层
  // import 解析失败，subagent 全量 2 秒即死。键名 SSOT = 本处；消费方 = pi-subagent-cli
  // src/pi-invocation.ts。刻意不进 ENGINE_ENV_DENY_LIST：嵌套 task pi 继承同锚定
  // （嵌套孙 pi 也必须锚定同一 binary，杜绝二级 PATH 兜底）。
  'TAIJI_AGENT_PI_EXECUTABLE',
];

/** buildEngineChildEnv 入参。 */
export interface EngineChildEnvOptions {
  /** L0：引擎数据根（隔离库/池/journal 都相对它推导；缺 env 且无注入引擎侧须显式报错） */
  dataDir: string;
  /** L0：执行器路径（descriptor command 的执行体；Electron 二进制时另置 electronRunAsNode） */
  engineNode?: string;
  /** L0：执行器为 Electron 二进制 → 注入 ELECTRON_RUN_AS_NODE=1 */
  electronRunAsNode?: boolean;
  /** L0：锚定 pi 可执行文件完整路径（findPiExecutable 产物；缺省 = 引擎侧落 PATH 兜底分支） */
  piExecutable?: string;
  /**
   * L0：引擎宿主（engine-host）进程的 env 透传通道。**注意它不是子代理身份通道**：
   * 引擎宿主是长驻进程（每窗口一个），而子代理身份（subagentId / depth 等）是 per-run 的
   * ——宿主级钉值只能得到进程级粗粒度值。2026-09-30 §2.7 裁决（路 A）后，身份改由引擎在
   * spawn 子 pi 时按 run 写回子进程 env，键表单源 = `src/identity-env.ts`，写入方 =
   * pi 引擎 `spawn-runner.ts` 的 `applyIdentityEnvToChildEnv`；本通道保留给宿主级
   * 基础设施键（历史用途见 docs/architecture/ext-simplify-17-shared-extraction.md §3.1 D4）。
   */
  identityEnv?: Record<string, string | undefined>;
  /** L2：manifest 声明的 envPrefixes 放行清单（保留前缀拒绝 + 形态校验） */
  envPrefixes?: readonly string[];
  /** L2：引擎私有 env 候选（descriptor processEnv；未声明前缀不放行 + warn） */
  processEnv?: Record<string, string | undefined>;
}

/** manifest envPrefixes 合法形态：大小写不敏感的 [A-Za-z0-9_]+（如 `MYENGINE_`）。 */
const ENV_PREFIX_SHAPE_RE = /^[A-Za-z0-9_]+$/;

/** deny/剥除键删除：Windows env 键语义不区分大小写，统一 lower-case 比较。 */
function deleteEnvKeysCaseInsensitive(
  env: Record<string, string>,
  names: readonly string[],
): void {
  const lowered = new Set(names.map((n) => n.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (lowered.has(key.toLowerCase())) delete env[key];
  }
}

/**
 * L2 前缀清单武装：逐条形态校验 + 保留前缀拒绝，非法条目丢弃 + warn（包继续可用）。
 * 返回 null 表示无任何合法前缀（跳过 processEnv 放行）。
 */
function compileManifestPrefixes(prefixes: readonly string[]): string[] | null {
  const compiled: string[] = [];
  for (const raw of prefixes) {
    if (!ENV_PREFIX_SHAPE_RE.test(raw)) {
      logger.warn(
        `envPrefixes entry dropped (invalid shape, expected ^[A-Za-z0-9_]+$): ${JSON.stringify(raw)}`,
      );
      continue;
    }
    const lowered = raw.toLowerCase();
    if (ENGINE_ENV_PREFIXES.some((reserved) => lowered.startsWith(reserved.toLowerCase()))) {
      logger.warn(
        `envPrefixes entry dropped (reserved prefix, infra keys are L0-only): ${JSON.stringify(raw)}`,
      );
      continue;
    }
    compiled.push(lowered);
  }
  return compiled.length > 0 ? compiled : null;
}

/**
 * L2 manifest 放行：envPrefixes 声明前缀的 processEnv 键写入 env。
 * - 双侧声明（processEnv + envPrefixes）→ compile 后按前缀放行，未命中 warn；
 * - 只声明 processEnv（manifest 无 envPrefixes）→ 全部不放行 + warn。
 */
function applyManifestAllowlist(
  env: Record<string, string>,
  opts: EngineChildEnvOptions,
): void {
  if (opts.processEnv !== undefined && opts.envPrefixes !== undefined) {
    const compiled = compileManifestPrefixes(opts.envPrefixes);
    if (compiled !== null) {
      for (const [key, value] of Object.entries(opts.processEnv)) {
        if (value === undefined) continue;
        const loweredKey = key.toLowerCase();
        if (compiled.some((prefix) => loweredKey.startsWith(prefix))) {
          env[key] = value;
        } else {
          logger.warn(`processEnv key not allowed (no declared envPrefix matches): ${key}`);
        }
      }
    }
  } else if (opts.processEnv !== undefined) {
    for (const key of Object.keys(opts.processEnv)) {
      logger.warn(`processEnv key not allowed (manifest declares no envPrefixes): ${key}`);
    }
  }
}

/**
 * L0 基础设施键显式注入（最后写入 = 最高优先级）：dataDir 恒注入 / engineNode、
 * ELECTRON_RUN_AS_NODE（条件）/ TAIJI_AGENT_SUBAGENT=1 / identityEnv。
 */
function injectL0InfraKeys(
  env: Record<string, string>,
  opts: EngineChildEnvOptions,
): void {
  env.TAIJI_AGENT_DATA_DIR = opts.dataDir;
  if (opts.engineNode !== undefined) env.TAIJI_AGENT_ENGINE_NODE = opts.engineNode;
  if (opts.electronRunAsNode === true) env.ELECTRON_RUN_AS_NODE = "1";
  env.TAIJI_AGENT_SUBAGENT = "1";
  if (opts.piExecutable !== undefined) env.TAIJI_AGENT_PI_EXECUTABLE = opts.piExecutable;
  if (opts.identityEnv !== undefined) {
    for (const [key, value] of Object.entries(opts.identityEnv)) {
      if (value !== undefined) env[key] = value;
    }
  }
}

/**
 * `buildEngineChildEnv(baseEnv, opts)`：引擎子进程 env 三层契约（高者覆盖低者）。
 *
 * 写死次序 = 先过滤（L1 deny/剥除 → L2 manifest 放行）后 L0 显式注入——
 * 「core 过滤之后显式注入」即此语义：baseEnv 是调用方（core/宿主）已过滤的基座，
 * L0 键在最后写入故不受 L1 剥除影响（交集为 ∅ 由测试断言兜底）。
 *
 * 层规格（impl-plan §2.12 三层表）：
 * - L0 基础设施键：TAIJI_AGENT_DATA_DIR / TAIJI_AGENT_ENGINE_NODE / ELECTRON_RUN_AS_NODE
 *   （条件）/ TAIJI_AGENT_SUBAGENT=1 / identityEnv（injectL0InfraKeys）；
 * - L1 deny + 显式剥除（恒高于 manifest 放行）：ENGINE_ENV_DENY_LIST
 *   （deny 两键 + 凭证键 + 预设回落两键）；
 * - L2 manifest 放行：envPrefixes 声明前缀的 processEnv 键（保留前缀拒绝、
 *   形态校验、未声明前缀不放行 + warn）（applyManifestAllowlist）。
 *
 * 红线：纯函数，不读写 process.env 本体，不 mutate 入参。
 */
export function buildEngineChildEnv(
  baseEnv: Record<string, string | undefined>,
  opts: EngineChildEnvOptions,
): Record<string, string> {
  // 基座拷贝（undefined 值不进 env——Node spawn 的 env 值须是 string）
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }

  // L1：deny + 显式剥除（先于 L0，保证 L0 注入不受剥除影响）
  deleteEnvKeysCaseInsensitive(env, ENGINE_ENV_DENY_LIST);

  // L2：manifest envPrefixes 放行 processEnv（在 L0 之前——L0 基础设施键优先级最高）
  applyManifestAllowlist(env, opts);

  // L1 兜底复检：deny/剥除恒高于 manifest 放行——宽前缀（如声明 TAIJI_ 形态的
  // 宽松清单）也不允许经 L2 把 deny 键带回来。L0 未注入，此回合只清 L2 写侧。
  deleteEnvKeysCaseInsensitive(env, ENGINE_ENV_DENY_LIST);

  // L0：基础设施键显式注入（最后写入 = 最高优先级）
  injectL0InfraKeys(env, opts);

  return env;
}

// ─────────────────────────────────────────────────────────────────────────────
// 通用出站构建器（引擎无关 deny 剥离）
// ─────────────────────────────────────────────────────────────────────────────

/** buildOutboundChildEnv 入参（SDK 版；语义见函数头注释）。 */
export interface BuildOutboundChildEnvOptions {
  /** 父进程 env 快照（调用方显式注入；本函数绝不改写它） */
  parentEnv: Record<string, string | undefined>;
  /** 强制注入/覆盖的键；值为 undefined 时执行删除语义 */
  extras?: Record<string, string | undefined>;
  /** 基座前缀白名单；缺省 = 全量继承父 env（与 shared 版的差异，见函数头注释） */
  prefixes?: readonly string[];
}

/**
 * 通用子进程出站 env 构建器（deny 剥离终态），供非引擎 spawn 面（worktree git
 * execFile 等）复用——R3 MF-C：deny 键不进 git 子进程，git hooks 等后代不再可能
 * 消费生命周期标志 / WS 令牌。
 *
 * 与 @taiji/shared 版 buildOutboundChildEnv 的刻意差异：**缺省不做白名单过滤**
 * （prefixes 省略 = 全量继承父 env + deny 剥除）。理由：SDK 消费方（zsw 宿主 /
 * 引擎 CLI）不可 import shared 的 ENV_WHITELIST_PREFIXES；引擎 spawn 的基座由
 * 调用方先经 buildEngineChildEnv 组装（其 baseEnv 已是 core 过滤后的），而
 * ambient 场景（git 需要 GIT_* / proxy / ssh 等）必须保留继承面——deny-by-default
 * 兜底语义与 shared 版一致。需要白名单形态时调用方显式传 prefixes。
 *
 * 红线：纯函数，不读写 process.env 本体，不 mutate 入参。
 */
export function buildOutboundChildEnv(
  opts: BuildOutboundChildEnvOptions,
): Record<string, string> {
  const out: Record<string, string> = {};
  const loweredPrefixes =
    opts.prefixes !== undefined
      ? opts.prefixes.map((p) => p.toLowerCase())
      : null;
  for (const [key, value] of Object.entries(opts.parentEnv)) {
    if (value === undefined) continue;
    if (loweredPrefixes !== null) {
      const loweredKey = key.toLowerCase();
      if (!loweredPrefixes.some((prefix) => loweredKey.startsWith(prefix))) continue;
    }
    out[key] = value;
  }
  if (opts.extras !== undefined) {
    for (const [key, value] of Object.entries(opts.extras)) {
      if (value !== undefined) out[key] = value;
      else delete out[key];
    }
  }
  deleteEnvKeysCaseInsensitive(out, ENGINE_ENV_DENY_LIST);
  return out;
}
