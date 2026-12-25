/**
 * 内置 effect 注册表 + WorkflowPorts 端口兑现（workflow 域重做 next 的宿主侧能力）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §2.3 / §6.4（外部写/执行
 * 副作用只能经 effect()，与 agent() 共用 step 检查点）、§9（不设硬截断）、
 * ADR-0122 / ADR-0190（无超时 / 无等待判死 / 无自动重试）。
 *
 * 机制在 core（`workflow/application/effect-registry.ts`，host 中立），本文件只做
 * 内置 handler（fs / git / proc / env / time）+ 端口兑现（createEffectPort → WorkflowPorts
 * 的 hasEffect / runEffect 两方法）。禁通用 shell 字符串拼接：git.exec / proc.exec 只收
 * argv 字符串数组（不经 shell 拼串）；除 proc.exec 显式传入正有限 `timeoutMs`（仅 SIGTERM
 * 终止、无延迟 SIGKILL 升级窗）外无任何 timeout / 重试 / 等待判死。中止（ctx.signal abort）
 * 统一只向进程组发 SIGTERM 并等 `close` 结算。
 *
 * 路径安全边界：相对路径以 ctx.workspace 为基 resolve，绝对路径原样采信（规范化后）。
 * 不做 workspace 越界硬拒——内置脚本（review-fix-loop 等）按设计要写 skill-data 根
 * （~/.agents/skill-data）与系统临时目录，硬拒会阻断合法内置脚本；路径来自冻结脚本
 * 的 effect 输入（纯 JSON），非用户任意输入通道。
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path, { type PlatformPath } from "node:path";

import { getLogger } from "@zhushanwen/pi-extension-logger";
import { EffectHandlerError, createEffectRegistry } from "@zhushanwen/subagent-core/workflow";
import type {
  EffectContext,
  StepOutcomeEnvelope,
  WorkflowEffectRegistry,
  WorkflowPorts,
} from "@zhushanwen/subagent-core/workflow";

/** runEffect 入参（engine 按 step 事实装配：effect 名 + 输入 + 稳定幂等键 + 归属与中止信号）。 */
type EffectCallRequest = {
  name: string;
  input: unknown;
  idempotencyKey: string;
  runId: string;
  stepIndex: number;
  attempt: number;
  workspace: string;
  signal: AbortSignal;
};

const logger = getLogger("workflow-next-effects");

/** timeout 命令约定的超时退出码（proc.exec 显式 timeoutMs 到点杀进程后回填）。 */
const PROC_TIMEOUT_EXIT_CODE = 124;

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function invalidInput(effectName: string, detail: string): EffectHandlerError {
  return new EffectHandlerError("invalid_effect_input", `${effectName}: ${detail}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function requireRecordInput(input: unknown, effectName: string): Record<string, unknown> {
  if (!isRecord(input)) {
    throw invalidInput(effectName, `输入必须是对象 { ... }，实际收到 ${describeValue(input)}`);
  }
  return input;
}

function requireStringField(record: Record<string, unknown>, field: string, effectName: string): string {
  const value = record[field];
  if (typeof value !== "string") {
    throw invalidInput(effectName, `字段 "${field}" 必须是 string，实际收到 ${describeValue(value)}`);
  }
  return value;
}

function requireNonEmptyStringField(record: Record<string, unknown>, field: string, effectName: string): string {
  const value = requireStringField(record, field, effectName);
  if (value.length === 0) {
    throw invalidInput(effectName, `字段 "${field}" 不能是空字符串`);
  }
  return value;
}

/** 相对路径以 ctx.workspace 为基；绝对路径原样采信（规范化）。 */
function resolveEffectPath(workspace: string, target: string): string {
  return path.resolve(workspace, target);
}

/** fs.writeFile：{ path, content } → { path }（UTF-8 直写、幂等覆盖；父目录自动 recursive 建齐）。 */
function fsWriteFile(input: unknown, ctx: EffectContext): { path: string } {
  const record = requireRecordInput(input, "fs.writeFile");
  const target = requireNonEmptyStringField(record, "path", "fs.writeFile");
  const content = requireStringField(record, "content", "fs.writeFile");
  const resolved = resolveEffectPath(ctx.workspace, target);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, content, "utf-8");
  return { path: resolved };
}

/**
 * fs.writeFileAtomic：{ path, content } → { path }（单 effect 内完成 写同目录唯一 tmp + rename 覆盖，
 * 避免「writeFile 与 rename 两个 step 之间中断后 tmp 未落盘 / rename 重复执行」的非原子配对窗口）。
 */
function fsWriteFileAtomic(input: unknown, ctx: EffectContext): { path: string } {
  const record = requireRecordInput(input, "fs.writeFileAtomic");
  const target = requireNonEmptyStringField(record, "path", "fs.writeFileAtomic");
  const content = requireStringField(record, "content", "fs.writeFileAtomic");
  const resolved = resolveEffectPath(ctx.workspace, target);
  const dir = path.dirname(resolved);
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, content, "utf-8");
    renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      logger.debug("[workflow-next-effects] writeFileAtomic tmp cleanup failed (best-effort)", {
        reason: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    }
    throw err;
  }
  return { path: resolved };
}

/** fs.appendFile：{ path, content } → { path }（UTF-8 追加，父目录自动 recursive 建齐）。 */
function fsAppendFile(input: unknown, ctx: EffectContext): { path: string } {
  const record = requireRecordInput(input, "fs.appendFile");
  const target = requireNonEmptyStringField(record, "path", "fs.appendFile");
  const content = requireStringField(record, "content", "fs.appendFile");
  const resolved = resolveEffectPath(ctx.workspace, target);
  mkdirSync(path.dirname(resolved), { recursive: true });
  appendFileSync(resolved, content, "utf-8");
  return { path: resolved };
}

/** fs.mkdir：{ path, recursive? } → { path }（recursive 缺省 true；返回规范化后的实际路径）。 */
function fsMkdir(input: unknown, ctx: EffectContext): { path: string } {
  const record = requireRecordInput(input, "fs.mkdir");
  const target = requireNonEmptyStringField(record, "path", "fs.mkdir");
  const recursiveRaw = record.recursive;
  if (recursiveRaw !== undefined && typeof recursiveRaw !== "boolean") {
    throw invalidInput("fs.mkdir", `字段 "recursive" 必须是 boolean，实际收到 ${describeValue(recursiveRaw)}`);
  }
  const recursive = recursiveRaw ?? true;
  const resolved = resolveEffectPath(ctx.workspace, target);
  mkdirSync(resolved, { recursive });
  return { path: resolved };
}

/**
 * fs.rename：{ from, to } → { from, to }。
 * 幂等兜底：from 不存在且 to 已存在时视作上次已完成 rename，返回成功（resume 重放不炸）；
 * 其余 fs 错误（带 string `code` 如 ENOENT / EXDEV）原样上抛，注册表采信该 code 进失败信封。
 */
function fsRename(input: unknown, ctx: EffectContext): { from: string; to: string } {
  const record = requireRecordInput(input, "fs.rename");
  const fromRaw = requireNonEmptyStringField(record, "from", "fs.rename");
  const toRaw = requireNonEmptyStringField(record, "to", "fs.rename");
  const from = resolveEffectPath(ctx.workspace, fromRaw);
  const to = resolveEffectPath(ctx.workspace, toRaw);
  try {
    renameSync(from, to);
  } catch (err) {
    if (isNodeErrorCode(err, "ENOENT") && !existsSync(from) && existsSync(to)) {
      return { from, to };
    }
    throw err;
  }
  return { from, to };
}

// ── 子进程执行共用原语（异步 spawn / 无输出截断 / abort 仅 SIGTERM 进程组等 close）──────

export type WorkflowChildEnvOptions = {
  isNodeBinDir?: (dir: string) => boolean;
  homeDir?: string;
  platform?: NodeJS.Platform;
  programFiles?: string;
  programFilesX86?: string;
  listDir?: (dir: string) => string[];
};

function compareNodeVersionNames(a: string, b: string): number {
  const left = a.replace(/^v/i, "").split(/[.-]/);
  const right = b.replace(/^v/i, "").split(/[.-]/);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const l = left[i] ?? "0";
    const r = right[i] ?? "0";
    if (l === r) continue;
    if (/^\d+$/.test(l) && /^\d+$/.test(r)) {
      const lNum = Number(l);
      const rNum = Number(r);
      if (lNum !== rNum) return lNum < rNum ? -1 : 1;
    }
    const textDiff = l.localeCompare(r);
    if (textDiff !== 0) return textDiff;
  }
  return a.localeCompare(b);
}

function findNvmNodeBinDir(
  homeDir: string,
  pathApi: PlatformPath,
  listDir: (dir: string) => string[],
  isNodeBinDir: (dir: string) => boolean,
): string | undefined {
  const versionsRoot = pathApi.join(homeDir, ".nvm", "versions", "node");
  let names: string[];
  try {
    names = listDir(versionsRoot);
  } catch {
    return undefined;
  }
  const sorted = [...names].sort((a, b) => compareNodeVersionNames(b, a));
  for (const name of sorted) {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) continue;
    const binDir = pathApi.join(versionsRoot, name, "bin");
    if (isNodeBinDir(binDir)) return binDir;
  }
  return undefined;
}

function realpathOrUndefined(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function createDefaultIsNodeBinDir(
  platform: NodeJS.Platform,
  engineNodePath: string | undefined,
  pathApi: PlatformPath,
): (dir: string) => boolean {
  const nodeFileName = platform === "win32" ? "node.exe" : "node";
  const electronPaths: string[] = [];
  if (engineNodePath) electronPaths.push(engineNodePath);
  if (process.versions.electron) electronPaths.push(process.execPath);
  return (dir: string): boolean => {
    if (!dir) return false;
    const candidate = pathApi.join(dir, nodeFileName);
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, constants.X_OK);
      const realCandidate = realpathSync(candidate);
      const realBaseName = pathApi.basename(realCandidate).toLowerCase();
      // 打包态 TAIJI_AGENT_ENGINE_NODE 指向宿主 Electron（macOS 二进制名可能是 TaiJi 而非 Electron），
      // 故既按路径/realpath 对账已知 Electron 路径，也按 realpath 文件名拦截 electron 别名链接。
      if (realBaseName === "electron" || realBaseName === "electron.exe") return false;
      const candidateResolved = pathApi.resolve(candidate);
      const realCandidateResolved = pathApi.resolve(realCandidate);
      for (const electronPath of electronPaths) {
        const electronReal = realpathOrUndefined(electronPath);
        if (pathApi.resolve(electronPath) === candidateResolved) return false;
        if (electronReal !== undefined && pathApi.resolve(electronReal) === realCandidateResolved) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  };
}

function normalizeDirKey(dir: string, pathApi: PlatformPath, isWin: boolean): string {
  const resolved = pathApi.resolve(dir);
  return isWin ? resolved.toLowerCase() : resolved;
}

/**
 * 工作流子进程（proc.exec / git.exec 含 pre-commit hooks）统一环境契约。
 * 不 mutate baseEnv；extraEnv 最后叠加，调用方显式传入的键视为其显式意图。
 */
/** 回退候选目录（nvm / volta / 平台包管理器路径）：纯 fs 判定不入 shell 探针。 */
function nodeBinFallbackCandidates(
  isWin: boolean,
  pathApi: PlatformPath,
  baseEnv: NodeJS.ProcessEnv,
  options: WorkflowChildEnvOptions,
  isNodeBinDir: (dir: string) => boolean,
): string[] {
  const candidates: string[] = [];
  if (isWin) {
    const programFiles = options.programFiles ?? baseEnv.ProgramFiles;
    const programFilesX86 = options.programFilesX86 ?? baseEnv["ProgramFiles(x86)"];
    if (programFiles) candidates.push(pathApi.join(programFiles, "nodejs"));
    if (programFilesX86) candidates.push(pathApi.join(programFilesX86, "nodejs"));
    return candidates;
  }
  const homeDir = options.homeDir ?? baseEnv.HOME ?? homedir();
  if (homeDir) {
    const listVersions = options.listDir ?? ((dir: string): string[] => readdirSync(dir));
    const nvmBinDir = findNvmNodeBinDir(homeDir, pathApi, listVersions, isNodeBinDir);
    if (nvmBinDir !== undefined) candidates.push(nvmBinDir);
    candidates.push(pathApi.join(homeDir, ".volta", "bin"));
  }
  candidates.push("/opt/homebrew/bin", "/usr/local/bin");
  return candidates;
}

/** 定位真 node bin 目录（PATH 内命中优先，未命中回退候选目录）。 */
function resolveNodeBinDir(
  rawEntries: string[],
  isWin: boolean,
  pathApi: PlatformPath,
  baseEnv: NodeJS.ProcessEnv,
  options: WorkflowChildEnvOptions,
  isNodeBinDir: (dir: string) => boolean,
): string | undefined {
  const hit = rawEntries.find((entry) => isNodeBinDir(entry));
  if (hit !== undefined) return hit;
  // 纯 fs 判定真 node bin 目录，禁 spawn shell 探针；找不到不伪造 wrapper、不拿 Electron 冒充 node。
  return nodeBinFallbackCandidates(isWin, pathApi, baseEnv, options, isNodeBinDir).find((dir) => isNodeBinDir(dir));
}

/** 去掉 Electron-as-node 变量（只供宿主引擎内部跑 JS 用，泄漏给业务子进程 / git hooks 会让
 *  git / pnpm / electron 走错二进制）。 */
function stripHostEngineEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleanBase: NodeJS.ProcessEnv = { ...baseEnv };
  delete cleanBase.ELECTRON_RUN_AS_NODE;
  delete cleanBase.TAIJI_AGENT_ENGINE_NODE;
  delete cleanBase.ELECTRON_NO_ASAR;
  delete cleanBase.ELECTRON_OVERRIDE_DIST_PATH;
  return cleanBase;
}

/**
 * 工作流子进程（proc.exec / git.exec 含 pre-commit hooks）统一环境契约。
 * 不 mutate baseEnv；extraEnv 最后叠加，调用方显式传入的键视为其显式意图。
 */
export function buildWorkflowChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
  options: WorkflowChildEnvOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const isWin = platform === "win32";
  const pathApi = isWin ? path.win32 : path.posix;
  const delimiter = pathApi.delimiter;
  const pathKey = isWin && baseEnv.PATH === undefined && baseEnv.Path !== undefined ? "Path" : "PATH";

  const cleanBase = stripHostEngineEnv(baseEnv);

  const originalPath = baseEnv[pathKey];
  const rawEntries = (originalPath ?? "").split(delimiter).filter((entry) => entry.length > 0);
  const isNodeBinDir =
    options.isNodeBinDir ??
    createDefaultIsNodeBinDir(platform, baseEnv.TAIJI_AGENT_ENGINE_NODE, pathApi);

  const nodeBinDir = resolveNodeBinDir(rawEntries, isWin, pathApi, baseEnv, options, isNodeBinDir);

  if (nodeBinDir !== undefined) {
    const targetKey = normalizeDirKey(nodeBinDir, pathApi, isWin);
    const rest = rawEntries.filter((entry) => normalizeDirKey(entry, pathApi, isWin) !== targetKey);
    cleanBase[pathKey] = [nodeBinDir, ...rest].join(delimiter);
  } else if (originalPath !== undefined) {
    cleanBase[pathKey] = rawEntries.join(delimiter);
  }

  return { ...cleanBase, ...extraEnv };
}

/** 给子进程所在进程组发信号（POSIX 负 pid 组信号优先，失败回退 child.kill；绝不发 SIGKILL 定时器）。 */
function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined && pid > 0 && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (groupErr) {
      logger.debug("[workflow-next-effects] process group signal failed, falling back to child.kill", {
        signal,
        reason: groupErr instanceof Error ? groupErr.message : String(groupErr),
      });
    }
  }
  try {
    child.kill(signal);
  } catch (killErr) {
    logger.debug("[workflow-next-effects] child.kill signal failed (process may have exited)", {
      signal,
      reason: killErr instanceof Error ? killErr.message : String(killErr),
    });
  }
}

type SpawnCollectResult =
  | { kind: "close"; code: number | null; stdout: string; stderr: string; timedOut: boolean }
  | { kind: "spawn-error"; error: Error };

/**
 * 异步 spawn 并收集完整 UTF-8 stdout/stderr（不截断、默认无墙钟 timeout）。
 * - `signal` abort：向进程组发 SIGTERM，等 `close` 结算；
 * - 显式 `timeoutMs`（仅正有限数由调用方传入）到点：标 `timedOut=true` 并发进程组 SIGTERM，等 `close`；
 * - 启动 `error`：立即以 `{ kind: "spawn-error" }` 结算（清 timeout 与 abort 监听，迟到 close 忽略）。
 */
function spawnAndCollect(params: {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<SpawnCollectResult> {
  const { command, args, options, signal, timeoutMs } = params;
  return new Promise<SpawnCollectResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, options);
    } catch (err) {
      resolve({ kind: "spawn-error", error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      signalProcessGroup(child, "SIGTERM");
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.once("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ kind: "spawn-error", error: err });
    });
    child.once("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        kind: "close",
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
      });
    });

    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        signalProcessGroup(child, "SIGTERM");
      }, timeoutMs);
    }
  });
}

/** git.exec：{ args: string[] } → { exitCode, stdout, stderr }（无 shell、无 timeout、输出不截断、消费 ctx.signal）。 */
async function gitExec(
  input: unknown,
  ctx: EffectContext,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const record = requireRecordInput(input, "git.exec");
  const rawArgs = record.args;
  if (!isStringArray(rawArgs)) {
    throw invalidInput("git.exec", `字段 "args" 必须是字符串数组（禁 shell 字符串），实际收到 ${describeValue(rawArgs)}`);
  }
  if (ctx.signal.aborted) {
    throw new EffectHandlerError("aborted", "git.exec 在中止状态下拒绝启动（ctx.signal 已 aborted）");
  }
  const result = await spawnAndCollect({
    command: "git",
    args: rawArgs,
    options: {
      cwd: ctx.workspace,
      // stdin 关闭：git 需要交互输入（凭据 / 编辑器）时立即失败而不是挂起等终端。
      stdio: ["ignore", "pipe", "pipe"],
      env: buildWorkflowChildEnv(process.env),
      windowsHide: true,
      detached: process.platform !== "win32",
    },
    signal: ctx.signal,
  });
  if (result.kind === "spawn-error") {
    throw new EffectHandlerError("git_unavailable", `git.exec 无法启动 git 进程：${result.error.message}`);
  }
  return {
    // code === null 表示被信号终止（非零退出码语义由调用方按 exitCode 判定）。
    exitCode: result.code ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function requireOptionalEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw invalidInput("proc.exec", `字段 "env" 必须是 Record<string, string>，实际收到 ${describeValue(value)}`);
  }
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val !== "string") {
      throw invalidInput("proc.exec", `字段 "env.${key}" 的值必须是 string，实际收到 ${describeValue(val)}`);
    }
    env[key] = val;
  }
  return env;
}

type ProcExecResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };

/**
 * proc.exec：{ cmd, args?, cwd?, timeoutMs?, env? } → { exitCode, stdout, stderr, timedOut }。
 * 纯 argv 无 shell；cwd 相对路径以 ctx.workspace 为基 resolve（缺省 ctx.workspace）；env 经
 * buildWorkflowChildEnv 统一净化并补真 node bin 目录后叠加 extraEnv；仅正有限 timeoutMs 生效
 * （到点 SIGTERM 进程组，不延迟 SIGKILL）；启动失败返回 exitCode 2（ENOENT）/ 1（其它 spawn
 * 错误）结果对象而非 throw，供脚本 world.run 同构消费。
 */
/** timeoutMs 字段校验与正有限值归一（非正/非有限视为不设超时）。 */
function resolveProcExecTimeout(timeoutRaw: unknown): number | undefined {
  if (timeoutRaw === undefined) return undefined;
  if (typeof timeoutRaw !== "number") {
    throw invalidInput("proc.exec", `字段 "timeoutMs" 必须是 number，实际收到 ${describeValue(timeoutRaw)}`);
  }
  return Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined;
}

/** spawn 失败结果对象（ENOENT → exitCode 2，其它 → 1）。 */
function spawnFailureResult(cmd: string, error: NodeJS.ErrnoException): ProcExecResult {
  if (isNodeErrorCode(error, "ENOENT")) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `[cmd-missing] 命令不存在: ${cmd}（不在 PATH）\n`,
      timedOut: false,
    };
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: `[spawn-error] ${error.message}\n`,
    timedOut: false,
  };
}

function spawnOutcomeToProcResult(
  result: Exclude<Awaited<ReturnType<typeof spawnAndCollect>>, { kind: "spawn-error" }>,
): ProcExecResult {
  return {
    exitCode: result.timedOut ? PROC_TIMEOUT_EXIT_CODE : (result.code ?? -1),
    stdout: result.stdout,
    stderr: result.stderr + (result.timedOut ? "\n[timeout] 子进程超时被终止\n" : ""),
    timedOut: result.timedOut,
  };
}

/**
 * proc.exec：{ cmd, args?, cwd?, timeoutMs?, env? } → { exitCode, stdout, stderr, timedOut }。
 * 纯 argv 无 shell；cwd 相对路径以 ctx.workspace 为基 resolve（缺省 ctx.workspace）；env 经
 * buildWorkflowChildEnv 统一净化并补真 node bin 目录后叠加 extraEnv；仅正有限 timeoutMs 生效
 * （到点 SIGTERM 进程组，不延迟 SIGKILL）；启动失败返回 exitCode 2（ENOENT）/ 1（其它 spawn
 * 错误）结果对象而非 throw，供脚本 world.run 同构消费。
 */
async function procExec(input: unknown, ctx: EffectContext): Promise<ProcExecResult> {
  const record = requireRecordInput(input, "proc.exec");
  const cmd = requireNonEmptyStringField(record, "cmd", "proc.exec");
  const argsRaw = record.args;
  if (argsRaw !== undefined && !isStringArray(argsRaw)) {
    throw invalidInput("proc.exec", `字段 "args" 必须是字符串数组，实际收到 ${describeValue(argsRaw)}`);
  }
  const cwdRaw = record.cwd;
  if (cwdRaw !== undefined && typeof cwdRaw !== "string") {
    throw invalidInput("proc.exec", `字段 "cwd" 必须是 string，实际收到 ${describeValue(cwdRaw)}`);
  }
  const timeoutMs = resolveProcExecTimeout(record.timeoutMs);
  const extraEnv = requireOptionalEnv(record.env);
  if (ctx.signal.aborted) {
    throw new EffectHandlerError("aborted", "proc.exec 在中止状态下拒绝启动（ctx.signal 已 aborted）");
  }
  const result = await spawnAndCollect({
    command: cmd,
    args: argsRaw ?? [],
    options: {
      cwd: cwdRaw !== undefined ? resolveEffectPath(ctx.workspace, cwdRaw) : ctx.workspace,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
      env: buildWorkflowChildEnv(process.env, extraEnv),
    },
    signal: ctx.signal,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  return result.kind === "spawn-error" ? spawnFailureResult(cmd, result.error) : spawnOutcomeToProcResult(result);
}

/** env.get：{ name } → { value: string | null }（读 process.env，缺失返 null）。 */
function envGet(input: unknown): { value: string | null } {
  const record = requireRecordInput(input, "env.get");
  const name = requireNonEmptyStringField(record, "name", "env.get");
  const value = process.env[name];
  return { value: value ?? null };
}

/** time.sleep：{ ms: number }（有限 >=0）→ { ms }；ctx.signal abort 清 timer 并 reject `aborted`。 */
function timeSleep(input: unknown, ctx: EffectContext): Promise<{ ms: number }> {
  const record = requireRecordInput(input, "time.sleep");
  const ms = record.ms;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw invalidInput("time.sleep", `字段 "ms" 必须是有限且 >= 0 的 number，实际收到 ${describeValue(ms)}`);
  }
  if (ctx.signal.aborted) {
    return Promise.reject(new EffectHandlerError("aborted", "sleep aborted"));
  }
  return new Promise<{ ms: number }>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      reject(new EffectHandlerError("aborted", "sleep aborted"));
    };
    const timer = setTimeout(() => {
      ctx.signal.removeEventListener("abort", onAbort);
      resolve({ ms });
    }, ms);
    ctx.signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * time.now：{} → { nowMs, iso }（脚本沙箱禁时钟，墙钟读取收敛为单一 effect step；结果落 step.settled，
 * resume 回放直接消费已 settled 值不重复执行，故回放确定性成立）。
 */
function timeNow(): { nowMs: number; iso: string } {
  const nowMs = Date.now();
  return { nowMs, iso: new Date(nowMs).toISOString() };
}

/** 内置 effect 注册表（10 个：fs×5 / git.exec / proc.exec / env.get / time×2）。 */
export function createBuiltinEffectRegistry(): WorkflowEffectRegistry {
  const registry = createEffectRegistry();
  registry.register("fs.writeFile", fsWriteFile);
  registry.register("fs.writeFileAtomic", fsWriteFileAtomic);
  registry.register("fs.appendFile", fsAppendFile);
  registry.register("fs.mkdir", fsMkdir);
  registry.register("fs.rename", fsRename);
  registry.register("git.exec", gitExec);
  registry.register("proc.exec", procExec);
  registry.register("env.get", envGet);
  registry.register("time.sleep", timeSleep);
  registry.register("time.now", timeNow);
  return registry;
}

/** WorkflowPorts 的 effect 两方法兑现（hasEffect 前置判定 + runEffect 透传注册表信封）。 */
export function createEffectPort(
  registry: WorkflowEffectRegistry,
): Pick<WorkflowPorts, "hasEffect" | "runEffect"> {
  return {
    hasEffect(name: string): boolean {
      return registry.has(name);
    },
    runEffect(call: EffectCallRequest): Promise<StepOutcomeEnvelope> {
      return registry.run(call.name, call.input, {
        idempotencyKey: call.idempotencyKey,
        runId: call.runId,
        stepIndex: call.stepIndex,
        attempt: call.attempt,
        workspace: call.workspace,
        signal: call.signal,
      });
    },
  };
}
