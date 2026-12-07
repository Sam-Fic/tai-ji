// src/pi-invocation.ts
//
// 定位 pi 二进制并组装 spawn 调用（W7 迁 pi 包，core engines/pi/pi-invocation.ts
// 逐字等价副本）。
//
// 处理三种运行时：
//   1. bun bundle（/$bunfs/root/ 虚拟脚本）→ 退化到 pi-in-PATH
//   2. 本进程从 pi 入口脚本启动（node + pi 入口）→ node <pi 入口> <args>
//   3. 其余（引擎 CLI 进程 / 测试 / 无脚本）→ pi <args>（依赖 PATH）
//
// 注意：分支 2 的前提是「本进程就是 pi 进程」（extension 宿主在主 pi 内直接 spawn
// task pi 的场景）。判定用白名单：argv[1] 的 basename 必须是 pi 的发行入口名——
// 默认拒绝，防止把本进程自身的非 pi 入口（如 staged 引擎的 index.js）当成 pi 入口
// 递归 spawn（spawn 出的进程读不懂 pi 指令，零输出直至送达看门狗判死）。

import * as fs from "node:fs";
import * as path from "node:path";

/** spawn 调用描述符：command + args（透传给 spawnEngineChild）。 */
export interface PiInvocation {
  /** 可执行文件路径（node/bun/pi 二进制）。 */
  command: string;
  /** 命令行参数（可能含 [scriptPath, ...userArgs] 或直接 [...userArgs]）。 */
  args: string[];
}

/** bun 虚拟文件系统前缀（非磁盘真实文件，不能直接 spawn）。 */
const BUN_VIRTUAL_PREFIX = "/$bunfs/root/";

/**
 * pi 发行入口名的白名单（分支 2 资格判据，默认拒绝）：
 *   - `cli.js`：npm 包真实入口（node 直接启动 / spawn 传真实路径形态）；
 *   - `pi` / `pi.exe` / `pi.cmd`：npm bin 形态——shebang/symlink 启动时 node 收到的
 *     argv[1] 是 bin 路径本身。
 * bun 虚拟路径（basename 同为 `pi`）由调用侧的 BUN_VIRTUAL_PREFIX 检查先行排除。
 * pi standalone binary 形态（pi-<plat>-<arch>）不经分支 2：binary 直接执行时
 * argv[1] 是用户参数而非文件路径，existsSync 不命中。
 */
const PI_ENTRY_BASENAME_RE = /^(?:cli\.js|pi(?:\.exe|\.cmd)?)$/i;

/**
 * pi 二进制 basename 白名单（分支 2 资格判据）：npm bin 形态（`pi`/`pi.exe`/`pi.cmd`）
 * + standalone 发行形态（`pi-<platform>-<arch>[.exe]`，命名 SSOT = runtime
 * find-pi-executable.ts 的 binaryName 推导）。
 *
 * 为什么需要：分支 2 的原判据只有「execPath 非 node/bun」——它假设「非通用运行时
 * ⇒ 本进程就是 pi standalone binary」。该假设在打包态 taiji 破裂：runtime 以宿主
 * Electron 二进制作 node 执行器 spawn 引擎 CLI 进程（ELECTRON_RUN_AS_NODE=1），
 * 引擎进程的 execPath 是 Electron 而非 pi 二进制——直接 spawn 它带 pi CLI 参数
 * （--mode rpc 等）会被 node 选项解析器拒掉（"bad option: --mode"，exit 9）。
 * 不命中本白名单时落分支 3（`pi` 走 PATH——runtime 引擎 env 已注入 pi 目录作
 * PATH 前缀，engine-launch-env.ts 的 piDir 注入即为此存在）。
 */
const PI_BINARY_BASENAME_RE = /^(?:pi(?:\.exe|\.cmd)?|pi-[a-z0-9]+-[a-z0-9]+(?:\.exe)?)$/i;

/**
 * 判断 execPath 的 basename 是否为通用运行时（node/bun）。
 * 通用运行时需要脚本路径才能启动 pi；非通用（pi standalone binary）可直接执行。
 */
function isGenericRuntime(execPath: string): boolean {
  const execName = path.basename(execPath).toLowerCase();
  return /^(node|bun)(\.exe)?$/.test(execName);
}

/** argv[1] 是否 pi 的发行入口（分支 2 资格判据，白名单词表见 {@link PI_ENTRY_BASENAME_RE}）。 */
function isPiEntryScript(scriptPath: string): boolean {
  return PI_ENTRY_BASENAME_RE.test(path.basename(scriptPath));
}

/** execPath basename 是否命中 pi 二进制命名（分支 2 资格判据，白名单见 {@link PI_BINARY_BASENAME_RE}）。 */
function isPiBinaryExecPath(execPath: string): boolean {
  return PI_BINARY_BASENAME_RE.test(path.basename(execPath));
}

/**
 * 组装 pi 子进程的 spawn 调用。
 *
 * 决策链（按优先级）：
 *   0. env 锚定（TAIJI_AGENT_PI_EXECUTABLE，runtime L0 注入）→ 锚定 binary <args>
 *      （basename ∈ pi 二进制白名单 + 磁盘存在双判据；杜绝分支 3 的 PATH 兜底被
 *      用户全局同名 pi 静默劫持——2026-12-07 undici 事故治本）
 *   1. 本进程从 pi 入口启动（argv[1] basename ∈ pi 发行入口白名单 + 真实磁盘文件
 *      + 非 bun 虚拟路径）→ <execPath> <argv[1]> <userArgs>（复现启动方式）
 *   2. execPath 自身即 pi 二进制（basename ∈ pi 二进制命名白名单）→ <execPath> <userArgs>
 *   3. 其余 → "pi" <userArgs>（依赖 PATH；taiji 宿主为引擎 env 注入 PATH 前缀，
 *      引擎 CLI 进程形态恒落此分支）
 *
 * 分支 2 的白名单判据是打包态 taiji 的修复锚点：引擎 CLI 进程由 runtime 以 Electron
 * 二进制作 node 执行器 spawn 时 execPath 非 node/bun 亦非 pi 命名——原「非通用
 * 运行时即 pi binary」假设会把它当 pi 直接 spawn，被 node 选项解析器拒掉 --mode。
 */
// [perf] 决策链只依赖 process.argv[1] / process.execPath（进程内恒定），唯一磁盘
// 探测（existsSync）结果按 argv[1] 值 memo——测试 mock 切换 argv[1] 自动失效重算。
let scriptExistsCache: { script: string | undefined; exists: boolean } | undefined;

/** process.argv[1] 是真实磁盘脚本（非 bun 虚拟路径）且存在。 */
function currentScriptExists(): boolean {
  const currentScript = process.argv[1];
  if (scriptExistsCache === undefined || scriptExistsCache.script !== currentScript) {
    scriptExistsCache = {
      script: currentScript,
      exists:
        currentScript !== undefined &&
        !currentScript.startsWith(BUN_VIRTUAL_PREFIX) &&
        fs.existsSync(currentScript),
    };
  }
  return scriptExistsCache.exists;
}

export function getPiInvocation(userArgs: string[]): PiInvocation {
  // 分支 0：runtime 注入的锚定 pi 可执行文件（TAIJI_AGENT_PI_EXECUTABLE，SDK L0 键）——
  // 显式锚定最高优先：打包态 taiji 的分支 3 走 PATH 按名 "pi" 兜底，用户机器 PATH 上
  // 存在同名全局 pi（任意版本/任意宿主形态）时静默劫持——2026-12-07 事故：nvm 全局
  // pi 1.1.0（Node 宿主）加载 staged network-proxy 的 undici 顶层 import 解析失败，
  // subagent 全量 2 秒即死（turns=0）。资格判据 = basename 命中 pi 二进制命名白名单
  // + 磁盘存在（env 残留失效时不得劫持正常兜底）。缺省 env = 行为不变（PATH 兜底）。
  const anchored = process.env.TAIJI_AGENT_PI_EXECUTABLE;
  if (
    anchored !== undefined && anchored !== '' &&
    isPiBinaryExecPath(anchored) && fs.existsSync(anchored)
  ) {
    return { command: anchored, args: userArgs };
  }

  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith(BUN_VIRTUAL_PREFIX);

  // 分支 1：本进程从 pi 入口启动 → 复现启动方式（node <pi 入口> <args>）。
  // 资格判据 = pi 入口白名单（默认拒绝）：本进程是引擎 CLI（argv[1] = staged
  // index.js / npm bin 等非 pi 入口）时不得复现，否则 spawn 出的是本进程自身
  // ——它按引擎协议解析 stdin，对 pi 指令零应答，run 只能等送达看门狗判死。
  if (
    currentScript !== undefined && !isBunVirtualScript && isPiEntryScript(currentScript) &&
    currentScriptExists()
  ) {
    return { command: process.execPath, args: [currentScript, ...userArgs] };
  }

  // 分支 2：execPath 自身即 pi 二进制（npm bin / standalone 发行形态）→ 直接执行。
  // 资格判据 = basename 命中 pi 二进制命名白名单（默认拒绝）：非 node/bun 且非 pi
  // 命名的 execPath（打包态 taiji 的 Electron 执行器形态）不得直接 spawn——它按
  // node 选项解析 argv，pi CLI flag（--mode rpc 等）会被拒（exit 9），落分支 3。
  if (!isGenericRuntime(process.execPath) && isPiBinaryExecPath(process.execPath)) {
    return { command: process.execPath, args: userArgs };
  }

  // 分支 3：通用运行时但脚本不可用 → 依赖 PATH
  return { command: "pi", args: userArgs };
}
