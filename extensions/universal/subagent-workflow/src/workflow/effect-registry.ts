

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

import { getLogger } from "@zhushanwen/pi-ext-kit/logger";
import { EffectHandlerError, createEffectRegistry } from "@zhushanwen/subagent-core/workflow";
import type {
  EffectContext,
  StepOutcomeEnvelope,
  WorkflowEffectRegistry,
  WorkflowPorts,
} from "@zhushanwen/subagent-core/workflow";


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


function resolveEffectPath(workspace: string, target: string): string {
  return path.resolve(workspace, target);
}


function fsWriteFile(input: unknown, ctx: EffectContext): { path: string } {
  const record = requireRecordInput(input, "fs.writeFile");
  const target = requireNonEmptyStringField(record, "path", "fs.writeFile");
  const content = requireStringField(record, "content", "fs.writeFile");
  const resolved = resolveEffectPath(ctx.workspace, target);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, content, "utf-8");
  return { path: resolved };
}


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


function fsAppendFile(input: unknown, ctx: EffectContext): { path: string } {
  const record = requireRecordInput(input, "fs.appendFile");
  const target = requireNonEmptyStringField(record, "path", "fs.appendFile");
  const content = requireStringField(record, "content", "fs.appendFile");
  const resolved = resolveEffectPath(ctx.workspace, target);
  mkdirSync(path.dirname(resolved), { recursive: true });
  appendFileSync(resolved, content, "utf-8");
  return { path: resolved };
}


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
  baseEnv: NodeJS.ProcessEnv,
  pathApi: PlatformPath,
): (dir: string) => boolean {
  const nodeFileName = platform === "win32" ? "node.exe" : "node";
  const electronPaths: string[] = [];
  // 仅 Electron 执行器才排除其同名路径；开发态 TAIJI_AGENT_NODE_EXEC 指真 node，不能误排除。
  // 形态信号读私有标记键（宿主 env 不带 ELECTRON_RUN_AS_NODE 本体），ELECTRON_RUN_AS_NODE 本体仅兼容外部显式传入形态。
  if (
    baseEnv.TAIJI_AGENT_NODE_EXEC &&
    (baseEnv.TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE === "1" || baseEnv.ELECTRON_RUN_AS_NODE === "1")
  ) {
    electronPaths.push(baseEnv.TAIJI_AGENT_NODE_EXEC);
  }
  if (process.versions.electron) electronPaths.push(process.execPath);
  return (dir: string): boolean => {
    if (!dir) return false;
    const candidate = pathApi.join(dir, nodeFileName);
    try {
      if (!statSync(candidate).isFile()) return false;
      accessSync(candidate, constants.X_OK);
      const realCandidate = realpathSync(candidate);
      const realBaseName = pathApi.basename(realCandidate).toLowerCase();
      
      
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
  
  return nodeBinFallbackCandidates(isWin, pathApi, baseEnv, options, isNodeBinDir).find((dir) => isNodeBinDir(dir));
}


// 宿主执行器侧 env 剥离表（workflow 子进程基线 env 用）：剥 Electron node 执行器与
// node 执行器路径键（含执行器形态标记键）。与 task pi 出站 deny 表
// （execution/pi/process/env.ts 的 ENGINE_ENV_DENY_LIST，六键身份/凭据键）分工不重叠：
// 本表管执行器形态，deny 表管身份外泄。
function stripHostEngineEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleanBase: NodeJS.ProcessEnv = { ...baseEnv };
  delete cleanBase.ELECTRON_RUN_AS_NODE;
  delete cleanBase.TAIJI_AGENT_NODE_EXEC;
  delete cleanBase.TAIJI_AGENT_NODE_EXEC_RUN_AS_NODE;
  delete cleanBase.ELECTRON_NO_ASAR;
  delete cleanBase.ELECTRON_OVERRIDE_DIST_PATH;
  return cleanBase;
}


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
    createDefaultIsNodeBinDir(platform, baseEnv, pathApi);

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


function resolveProcExecTimeout(timeoutRaw: unknown): number | undefined {
  if (timeoutRaw === undefined) return undefined;
  if (typeof timeoutRaw !== "number") {
    throw invalidInput("proc.exec", `字段 "timeoutMs" 必须是 number，实际收到 ${describeValue(timeoutRaw)}`);
  }
  return Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined;
}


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


function envGet(input: unknown): { value: string | null } {
  const record = requireRecordInput(input, "env.get");
  const name = requireNonEmptyStringField(record, "name", "env.get");
  const value = process.env[name];
  return { value: value ?? null };
}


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


function timeNow(): { nowMs: number; iso: string } {
  const nowMs = Date.now();
  return { nowMs, iso: new Date(nowMs).toISOString() };
}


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
