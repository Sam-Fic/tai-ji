// src/pi-invocation.ts
//
// 定位 pi 二进制并组装 spawn 调用（W7 迁 pi 包，core engines/pi/pi-invocation.ts
// 逐字等价副本）。
//
// 决策链三分支（与下方 getPiInvocation 一致）：
//   1. 本进程从 pi 入口脚本启动（node + pi 入口）→ node <pi 入口> <args>
//   2. execPath 自身即 pi 二进制 → <execPath> <args>
//   3. 其余（bun bundle / 测试 / Electron 执行器宿主）→ 按事实探测选可执行文件：
//      execPath 同目录的 pi-<plat>-<arch> → PATH 各目录的 pi-<plat>-<arch> →
//      PATH 各目录的 "pi" → 全 miss 时裸 "pi"（保底依赖 PATH，spawn ENOENT 显式失败）
//
// 注意：分支 1 的前提是「本进程就是 pi 进程」（extension 宿主在主 pi 内直接 spawn
// task pi 的场景）。判定用白名单：argv[1] 的 basename 必须是 pi 的发行入口名——
// 默认拒绝，防止把本进程自身的非 pi 入口脚本当成 pi 入口递归 spawn（spawn 出的
// 进程读不懂 pi 指令，零输出直至用户手动停止收终）。

import * as fs from "node:fs";
import * as path from "node:path";

/** spawn 调用描述符：command + args（透传给 spawnEngineChild）。 */
export type PiInvocation = {
  /** 可执行文件路径（node/bun/pi 二进制）。 */
  command: string;
  /** 命令行参数（可能含 [scriptPath, ...userArgs] 或直接 [...userArgs]）。 */
  args: string[];
};
/** bun 虚拟文件系统前缀（非磁盘真实文件，不能直接 spawn）。 */
const BUN_VIRTUAL_PREFIX = "/$bunfs/root/";

/**
 * pi 发行入口名的白名单（分支 1 资格判据，默认拒绝）：
 *   - `cli.js`：npm 包真实入口（node 直接启动 / spawn 传真实路径形态）；
 *   - `pi` / `pi.exe` / `pi.cmd`：npm bin 形态——shebang/symlink 启动时 node 收到的
 *     argv[1] 是 bin 路径本身。
 * bun 虚拟路径（basename 同为 `pi`）由调用侧的 BUN_VIRTUAL_PREFIX 检查先行排除。
 * pi standalone binary 形态（pi-<plat>-<arch>）不经分支 1：binary 直接执行时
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
 * Electron 二进制作 node 执行器 spawn 子进程（ELECTRON_RUN_AS_NODE=1），
 * 执行器进程的 execPath 是 Electron 而非 pi 二进制——直接 spawn 它带 pi CLI 参数
 * （--mode rpc 等）会被 node 选项解析器拒掉（"bad option: --mode"，exit 9）。
 * 不命中本白名单时落分支 3（`pi` 走 PATH——runtime spawn 侧已注入 pi 目录作
 * PATH 前缀，process-manager 的 piDir 注入即为此存在）。
 */
const PI_BINARY_BASENAME_RE = /^(?:pi(?:\.exe|\.cmd)?|pi-[a-z0-9]+-[a-z0-9]+(?:\.exe)?)$/i;

/**
 * pi 发行二进制名镜像推导（与 @taiji/shared piBinaryName 同公式）：
 * `pi-<plat>-<arch>`，win32 形态 `pi-windows-<arch>.exe`。
 * 为什么镜像而不 import：本包依赖闭包零 @taiji/shared（D9-① 闭包红线：零宿主专属依赖），
 * 以同公式本地推导；词形漂移由同文件 PI_BINARY_BASENAME_RE 白名单锚定
 * （`pi-windows-arm64.exe` 与 `pi-darwin-arm64` 均命中同一正则）。
 */
function platformPiBinaryName(): string {
  const platform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin";
  const arch = process.arch === "x64" ? "x64" : "arm64";
  return platform === "win32" ? `pi-windows-${arch}.exe` : `pi-${platform}-${arch}`;
}

/** 文件存在且对当前进程可执行（事实探测，纯同步零等待）。 */
function isExecutableFile(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** PATH 环境值拆目录（空段丢弃；win32 兼容分号分隔）。 */
function pathDirs(): string[] {
  const raw = process.env.PATH ?? "";
  return raw.split(process.platform === "win32" ? ";" : ":").filter((d) => d !== "");
}

/**
 * 判断 execPath 的 basename 是否为通用运行时（node/bun）。
 * 通用运行时需要脚本路径才能启动 pi；非通用（pi standalone binary）可直接执行。
 */
function isGenericRuntime(execPath: string): boolean {
  const execName = path.basename(execPath).toLowerCase();
  return /^(node|bun)(\.exe)?$/.test(execName);
}

/** argv[1] 是否 pi 的发行入口（分支 1 资格判据，白名单词表见 {@link PI_ENTRY_BASENAME_RE}）。 */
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
 *   1. 本进程从 pi 入口启动（argv[1] basename ∈ pi 发行入口白名单 + 真实磁盘文件
 *      + 非 bun 虚拟路径）→ <execPath> <argv[1]> <userArgs>（复现启动方式）
 *   2. execPath 自身即 pi 二进制（basename ∈ pi 二进制命名白名单）→ <execPath> <userArgs>
 *   3. 其余 → 事实探测选可执行文件（见分支 3 注释）：execPath 同目录 / PATH 各目录
 *      优先找 pi-<plat>-<arch> 发行形态，再退 "pi"；全 miss 保底裸 "pi"
 *      （依赖 PATH；taiji 宿主为子进程 env 注入 pi 目录作 PATH 前缀，
 *      process-manager 的 piDir 注入即为此存在）
 *
 * 分支 2 的白名单判据是打包态 taiji 的修复锚点：子进程由 runtime 以 Electron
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
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith(BUN_VIRTUAL_PREFIX);

  // 分支 1：本进程从 pi 入口启动 → 复现启动方式（node <pi 入口> <args>）。
  // 资格判据 = pi 入口白名单（默认拒绝）：本进程 argv[1] 非 pi 入口脚本
  // （npm bin / 其它脚本等形态）时不得复现，否则 spawn 出的是本进程自身
  // ——它不按 pi 协议解析 stdin，对 pi 指令零应答，run 只能等用户手动停止收终。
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

  // 分支 3：通用运行时但脚本不可用 → 事实探测选可执行文件。
  // 为什么要探测而不是裸 "pi"：打包 pi 发行目录里的二进制叫 pi-<plat>-<arch>
  // （无名为 "pi" 的文件），PATH 无全局 pi 时裸 "pi" spawn 恒 ENOENT。发行形态
  // 优先（execPath 同目录 = 本宿主自带的 task pi；再扫 PATH），"pi" 只是最后的
  // 开发者本机形态回退。全探测纯同步 fs 存在性 + X_OK，零等待零时间逻辑。
  const platformBinary = platformPiBinaryName();
  const execDir = path.dirname(process.execPath);
  const candidates = [
    path.join(execDir, platformBinary),
    ...pathDirs().map((dir) => path.join(dir, platformBinary)),
    ...pathDirs().map((dir) => path.join(dir, "pi")),
  ];
  const found = candidates.find(isExecutableFile);
  return { command: found ?? "pi", args: userArgs };
}
