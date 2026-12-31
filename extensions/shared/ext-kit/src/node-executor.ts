// src/node-executor.ts
//
// 引擎 CLI 启动解析（W9，impl-plan §2.9「启动解析（宿主 × 平台二维矩阵）」）。
//
// 为什么在 SDK：core/引擎包都不可 import runtime（runtime 包只存在于 taiji 宿主
// 链），而矩阵的三宿主（pi 扩展 / runtime sidecar / standalone）两侧都要消费同一套
// 解析规则。（原「执行器探针」——spawn --eval process.exit(0) 验证 + 5s 超时——已随
// 时间机制删除：执行器好坏由引擎 spawn 后的实际退出/握手链兜底报错。）
//
// 矩阵（规格逐行对应）：
//   ① pi 扩展宿主（打包）：process.execPath 是 Bun standalone binary，再拉就是又起
//      一个 pi——必须用注入执行器 TAIJI_AGENT_ENGINE_NODE（单一名字）；执行器为
//      Electron 二进制时同时带
//      ELECTRON_RUN_AS_NODE=1；首次使用前跑探针，失败 → engine_not_found + 指引。
//   ② runtime sidecar：process.execPath + ELECTRON_RUN_AS_NODE=1（sidecar 本身由主进程
//      以该形态 spawn，其 execPath 即宿主 Electron / dev node）。
//   ③ standalone pi / zsw：PATH node（缺 node → engine_not_found + 安装指引）。
//   Windows：入口 .mjs 不需 shim；引擎声明 .cmd → 禁 shell:true，改显式
//   cmd.exe /c + 参数数组。
//
// env 名常量与 packages/shared/src/constants.ts 的 W9 挂载块同源（SDK 不 import
// shared——F9，见 env.ts 头注释同款理由）。

export const NODE_EXEC_ENV = "TAIJI_AGENT_NODE_EXEC";
/**
 * 执行器形态标记（私有键）：runtime 判定自身为 Electron-as-node 时置 '1'，
 * 供 ext-kit 判定 launch 需否局部补 ELECTRON_RUN_AS_NODE。不用宿主 env 里的
 * ELECTRON_RUN_AS_NODE 本体传信号——bash 孙代全量继承宿主 env，带上它会
 * 把用户 bash 里启动的 Electron GUI 误转 node 模式；私有键对 bash 无任何语义。
 */
export const NODE_EXEC_RUN_AS_NODE_ENV = "TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE";

/** 宿主形态（矩阵行；EngineClient 的 hostKind 自由字符串经 hostKindOf 归一）。 */
export type EngineNodeHostKind = "pi-extension" | "runtime-sidecar" | "standalone";

/** resolveEngineNodeLaunch 的可注入项（测试隔离用；生产全部走缺省推导）。 */
export interface EngineNodeLaunchOptions {
  entryPath: string;
  args?: readonly string[];
  hostKind: EngineNodeHostKind;
  env?: Record<string, string | undefined>;
  execPath?: string;
  isElectronHost?: boolean;
  platform?: NodeJS.Platform;
}

/** 解析结果：spawn(command, args) 形态 + buildEngineChildEnv 的 electronRunAsNode 输入。 */
export interface EngineNodeLaunch {
  command: string;
  args: string[];
  electronRunAsNode: boolean;
}


export class NodeExecutorError extends Error {
  readonly code: string;
  readonly recovery: string;

  constructor(code: string, detail: string, recovery: string) {
    super(`${code}: ${detail}`);
    this.name = "NodeExecutorError";
    this.code = code;
    this.recovery = recovery;
  }
}


function engineNotFound(detail: string, recovery: string): NodeExecutorError {
  return new NodeExecutorError("engine_not_found", detail, recovery);
}

/** 传入 opts.env 的快照（矩阵① env 缺省 = 宿主 process.env）。 */
function launchEnvOf(opts: EngineNodeLaunchOptions): Record<string, string | undefined> {
  return opts.env ?? process.env;
}


function injectedNodeExec(env: Record<string, string | undefined>): string | undefined {
  return env[NODE_EXEC_ENV]?.trim() || undefined;
}

function resolvePiExtensionLaunch(
  entryPath: string,
  entryArgs: string[],
  env: Record<string, string | undefined>,
): EngineNodeLaunch {
  const nodeExec = injectedNodeExec(env);
  if (nodeExec === undefined) {
    // code 保留 engine_not_found 兼容外部错误码分支；面向用户文案不再带 engine 语义。
    throw engineNotFound(
      `node 执行器未注入：pi 扩展宿主缺少 ${NODE_EXEC_ENV}（宿主 process.execPath 是 pi binary，不是 node 执行器）`,
      `恢复动作：确认 taiji runtime 启动 pi 宿主时已注入 ${NODE_EXEC_ENV}；`
        + `打包版若仍缺失请按打包回归上报，独立 pi 未注入时按 standalone 分支处理。`,
    );
  }
  // Electron 执行器判定：私有标记键优先（宿主 env 不写 ELECTRON_RUN_AS_NODE 本体），
  // 兼容外部调用方显式传 ELECTRON_RUN_AS_NODE 的旧形态。
  const isElectron = env[NODE_EXEC_RUN_AS_NODE_ENV] === "1" || env.ELECTRON_RUN_AS_NODE === "1";
  return { command: nodeExec, args: [entryPath, ...entryArgs], electronRunAsNode: isElectron };
}

/**
 * 矩阵②：runtime sidecar——process.execPath + ELECTRON_RUN_AS_NODE=1（Electron 宿主时）。
 */
function resolveRuntimeSidecarLaunch(
  entryPath: string,
  entryArgs: string[],
  opts: EngineNodeLaunchOptions,
): EngineNodeLaunch {
  const execPath = opts.execPath ?? process.execPath;
  const isElectron = opts.isElectronHost ?? process.versions.electron !== undefined;
  return { command: execPath, args: [entryPath, ...entryArgs], electronRunAsNode: isElectron };
}

/** 矩阵③：standalone——PATH node。 */
function resolveStandaloneLaunch(
  entryPath: string,
  entryArgs: string[],
): EngineNodeLaunch {
  return { command: "node", args: [entryPath, ...entryArgs], electronRunAsNode: false };
}

/**
 * 宿主 × 平台二维矩阵解析（W9 §2.9）。返回 spawn argv；不直接 spawn——调用方
 * （EngineClient / runtime）持有各自的平台参数（detached / 进程组收割语义）。
 *
 * 判定序（与规格逐行对应）：
 *   Windows + entry .cmd → cmd.exe /c 显式形态（禁 shell:true 的注入通道）；
 *   pi-extension → 注入执行器（env TAIJI_AGENT_ENGINE_NODE），缺失 =
 *     engine_not_found + 指引；
 *   runtime-sidecar → process.execPath（Electron 时 electronRunAsNode）；
 *   standalone → PATH node；
 *   其余（dev 形态、非 Windows 非 .cmd、无矩阵命中的兜底）→ 直接 spawn 入口本体
 *   （shebang `#!/usr/bin/env node` 走 PATH node——引擎 bin 均带 shebang，dev/独立
 *   安装形态与现状一致）。
 */
export async function resolveEngineNodeLaunch(
  opts: EngineNodeLaunchOptions,
): Promise<EngineNodeLaunch> {
  const platform = opts.platform ?? process.platform;
  const entryArgs = [...(opts.args ?? [])];

  if (platform === "win32" && opts.entryPath.toLowerCase().endsWith(".cmd")) {
    return {
      command: "cmd.exe",
      args: ["/c", opts.entryPath, ...entryArgs],
      electronRunAsNode: false,
    };
  }

  if (!/\.(?:js|mjs|cjs|ts)$/i.test(opts.entryPath)) {
    return { command: opts.entryPath, args: entryArgs, electronRunAsNode: false };
  }

  if (opts.hostKind === "pi-extension") {
    return resolvePiExtensionLaunch(opts.entryPath, entryArgs, launchEnvOf(opts));
  }

  if (opts.hostKind === "runtime-sidecar") {
    return resolveRuntimeSidecarLaunch(opts.entryPath, entryArgs, opts);
  }

  if (opts.hostKind === "standalone") {
    return resolveStandaloneLaunch(opts.entryPath, entryArgs);
  }

  return { command: opts.entryPath, args: entryArgs, electronRunAsNode: false };
}

/**
 * EngineClient 的自由字符串 hostKind（'pi' / 'runtime' / …）→ 矩阵行归一：
 *   'runtime*' → runtime-sidecar（②：sidecar execPath 权威）；
 *   env 已注入 TAIJI_AGENT_ENGINE_NODE（打包态 runtime 注入主 pi 进程的通道）→
 *     pi-extension（①：必须用注入执行器——pi 宿主自身 execPath 是 pi binary）；
 *   其余 → standalone（③：PATH node）。
 */
export function hostKindOf(
  hostKind: string,
  env: Record<string, string | undefined> = process.env,
): EngineNodeHostKind {
  if (hostKind.startsWith("runtime")) return "runtime-sidecar";
  if (injectedNodeExec(env) !== undefined) return "pi-extension";
  return "standalone";
}
