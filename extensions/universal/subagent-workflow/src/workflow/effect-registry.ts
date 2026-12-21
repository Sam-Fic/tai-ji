/**
 * 内置 effect 注册表 + WorkflowPorts 端口兑现（workflow 域重做 next 的宿主侧能力）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §2.3 / §6.4（外部写/执行
 * 副作用只能经 effect()，与 agent() 共用 step 检查点）、§9（不设硬截断）、
 * ADR-0122 / ADR-0190（无超时 / 无等待判死 / 无自动重试）。
 *
 * 机制在 core（`workflow/application/effect-registry.ts`，host 中立），本文件只做
 * 内置 handler（fs / git / env）+ 端口兑现（createEffectPort → WorkflowPorts 的
 * hasEffect / runEffect 两方法）。禁通用 shell：git 只收 argv 字符串数组（不经
 * shell 拼串），无任何 timeout / 重试 / 等待。
 *
 * 路径安全边界：相对路径以 ctx.workspace 为基 resolve，绝对路径原样采信（规范化后）。
 * 不做 workspace 越界硬拒——内置脚本（review-fix-loop 等）按设计要写 skill-data 根
 * （~/.agents/skill-data）与系统临时目录，硬拒会阻断合法内置脚本；路径来自冻结脚本
 * 的 effect 输入（纯 JSON），非用户任意输入通道。
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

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
 * fs 抛出的 Node 错误带 string `code`（ENOENT / EXDEV 等），注册表采信该 code 进失败信封。
 */
function fsRename(input: unknown, ctx: EffectContext): { from: string; to: string } {
  const record = requireRecordInput(input, "fs.rename");
  const fromRaw = requireNonEmptyStringField(record, "from", "fs.rename");
  const toRaw = requireNonEmptyStringField(record, "to", "fs.rename");
  const from = resolveEffectPath(ctx.workspace, fromRaw);
  const to = resolveEffectPath(ctx.workspace, toRaw);
  renameSync(from, to);
  return { from, to };
}

/** git.exec：{ args: string[] } → { exitCode, stdout, stderr }（无 shell、无 timeout、输出不截断）。 */
function gitExec(input: unknown, ctx: EffectContext): { exitCode: number; stdout: string; stderr: string } {
  const record = requireRecordInput(input, "git.exec");
  const rawArgs = record.args;
  if (!isStringArray(rawArgs)) {
    throw invalidInput("git.exec", `字段 "args" 必须是字符串数组（禁 shell 字符串），实际收到 ${describeValue(rawArgs)}`);
  }
  const result = spawnSync("git", rawArgs, {
    cwd: ctx.workspace,
    encoding: "utf-8",
    // stdin 关闭：git 需要交互输入（凭据 / 编辑器）时立即失败而不是挂起等终端。
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    // 不传 timeout：ADR-0190 禁任务级墙钟超时（挂死由用户手动停止收终）。
    // maxBuffer 拉到 MAX_SAFE_INTEGER：spawnSync 默认 1MiB 会截断输出并杀进程，
    // 违反 D10/I9 不设硬截断。
    maxBuffer: Number.MAX_SAFE_INTEGER,
  });
  if (result.error !== undefined) {
    throw new EffectHandlerError("git_unavailable", `git.exec 无法启动 git 进程：${result.error.message}`);
  }
  return {
    // status === null 表示被信号终止（非零退出码语义由调用方按 exitCode 判定）。
    exitCode: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** env.get：{ name } → { value: string | null }（读 process.env，缺失返 null）。 */
function envGet(input: unknown): { value: string | null } {
  const record = requireRecordInput(input, "env.get");
  const name = requireNonEmptyStringField(record, "name", "env.get");
  const value = process.env[name];
  return { value: value ?? null };
}

/** 内置 effect 注册表（5 个：fs.writeFile / fs.mkdir / fs.rename / git.exec / env.get）。 */
export function createBuiltinEffectRegistry(): WorkflowEffectRegistry {
  const registry = createEffectRegistry();
  registry.register("fs.writeFile", fsWriteFile);
  registry.register("fs.mkdir", fsMkdir);
  registry.register("fs.rename", fsRename);
  registry.register("git.exec", gitExec);
  registry.register("env.get", envGet);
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
