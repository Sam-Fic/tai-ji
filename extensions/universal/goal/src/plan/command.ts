import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { activatePlanMode, resolveSkills } from "./enter.js";
import type { SkillResolution } from "./enter.js";
import type { SkillRef } from "./prompts.js";
import { exitPlanMode } from "./tool.js";
import type { PlanCtx, PlanState } from "./state.js";
import { PLAN_CONTEXT_CUSTOM_TYPE, getPlanState } from "./state.js";

/** /plan 参数解析产物：requirement = 最早 flag 标记前的自由文本；skills / templatePath 为 undefined = 未提供对应 flag */
export interface ParsedPlanArgs {
  requirement: string;
  skills: string[] | undefined;
  /** --template 的原始值（flag 后至命令结尾整段 trim，不切分——含空格路径天然支持，无需引号约定） */
  templatePath: string | undefined;
}

/**
 * --skills / --template 解析定则：
 * - 标记 = 独立 token（\b 词边界防 `--skillsabc` / `--templatex` 误切）；
 * - 值语义两 flag 同构 = flag 之后至命令结尾的整段文本（requirement 取最早出现
 *   flag 之前的部分）：
 *   - `--skills` 按逗号原样切分 + 每项去首尾空格——内部空格保留（「code review」
 *     「中文 技能」不丢字符），切分后空项丢弃（容忍尾逗号/连续逗号）；
 *   - `--template` 不切分——trim 后整段即路径（D5）；
 * - flag 提供但值为空 = 显式错误（E1 fail-fast，不静默忽略——用户显式用了 flag
 *   却没给值多半是打错了）；
 * - 两 flag 同给 = 互斥 fail-fast（消费方 handleEnterPlanMode 判定，§3.1——
 *   解析层照常返回两个字段供其判定）。
 */
export function parsePlanArgs(args: string): ParsedPlanArgs {
  const skillsMatch = /(?:^|\s)--skills\b/.exec(args);
  const templateMatch = /(?:^|\s)--template\b/.exec(args);
  if (!skillsMatch && !templateMatch) {
    return { requirement: args.trim(), skills: undefined, templatePath: undefined };
  }
  const firstFlagIndex = Math.min(
    skillsMatch?.index ?? Number.POSITIVE_INFINITY,
    templateMatch?.index ?? Number.POSITIVE_INFINITY,
  );
  const requirement = args.slice(0, firstFlagIndex).trim();
  const skills = skillsMatch === null
    ? undefined
    : args
        .slice(skillsMatch.index + skillsMatch[0].length)
        .trim()
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
  const templatePath = templateMatch === null
    ? undefined
    : args.slice(templateMatch.index + templateMatch[0].length).trim();
  return { requirement, skills, templatePath };
}

/** --template 校验结果：ok=false 时 problem 为 fail-fast 回复的问题句（自带用法样例） */
export type TemplateFileResolution =
  | { ok: true; absPath: string }
  | { ok: false; problem: string };

/** --template 系报错附带的用法样例（错误 → 纠正闭环） */
const TEMPLATE_USAGE_SAMPLE = "e.g. /plan <requirement> --template /path/to/template.md";

/**
 * --template 值解析与校验（D5）：
 * - `~` 前缀展开（os.homedir，仅 `~` 本身与 `~/` 前缀——`~name` 不展开，
 *   无 per-user home 展开语义）；
 * - 相对路径相对 ctx.cwd（pi 进程 cwd = 项目根）解析，不做额外路径猜测；
 * - 存在性校验先于 .md 校验，两失败文案分家（not found / not a markdown file），
 *   报错一律带解析后的绝对路径供用户核对。
 */
export function resolveTemplateFile(raw: string, projectDir: string): TemplateFileResolution {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, problem: `--template was given but no path followed it. ${TEMPLATE_USAGE_SAMPLE}` };
  }
  const expanded = trimmed === "~" || trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(1)) : trimmed;
  const absPath = path.resolve(projectDir, expanded);
  if (!fs.existsSync(absPath)) {
    return { ok: false, problem: `Template file not found: ${absPath}. ${TEMPLATE_USAGE_SAMPLE}` };
  }
  if (!absPath.endsWith(".md")) {
    return { ok: false, problem: `Not a markdown file: ${absPath}. ${TEMPLATE_USAGE_SAMPLE}` };
  }
  return { ok: true, absPath };
}

/**
 * E1 校验与技能名归一已迁至 enter.ts（slash 与 plan(enter) tool 两入口共用）。
 * 本文件只保留 slash 命令的入参解析（--skills/--template flag）与投递通道。
 */

export function registerPlanCommand(
  pi: ExtensionAPI,
  planCtx: PlanCtx,
): void {
  pi.registerCommand("plan", {
    description:
      "Enter plan mode: /plan [description] [--skills a,b] or /plan [description] --template <path-to-markdown>. " +
      "Subcommands: /plan abort, /plan status. " +
      "With no args, show status or detect existing plan.",
    getArgumentCompletions(prefix: string) {
      const parts = prefix.trimStart().split(/\s+/).filter(Boolean);
      // More than 1 token means the user is typing a free-text requirement, no completion.
      if (parts.length > 1) return null;
      const trimmed = (parts[0] ?? "").toLowerCase();
      const opts = [
        { label: "abort", value: "abort", description: "取消活跃的 plan mode" },
        { label: "status", value: "status", description: "查看 plan mode 状态" },
      ];
      return trimmed === "" ? opts : opts.filter((o) => o.label.startsWith(trimmed));
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      const trimmed = args.trim();
      const sessionId = ctx.sessionManager.getSessionId();
      const state = getPlanState(planCtx.states, sessionId, ctx);

      if (trimmed === "abort") {
        runPlanAbort(pi, planCtx, ctx);
        return;
      }

      if (trimmed === "status") {
        handleStatus(ctx, state);
        return;
      }

      if (state.isActive && !trimmed) {
        handleStatus(ctx, state);
        return;
      }

      if (state.isActive && trimmed) {
        ctx.ui.notify("Plan mode is already active. Use /plan abort to cancel first.", "warning");
        return;
      }

      // Reentry: check for existing plan files in .tmp/plans/
      if (!state.isActive && !trimmed) {
        const projectDir = ctx.cwd;
        const plansDir = path.join(projectDir, ".tmp", "plans");
        const existingPlans = findExistingPlans(plansDir);
        if (existingPlans.length > 0) {
          // D10②：选项清单经 display:false 注入（LLM 消费），用户可见性由 notify 承担
          // （现状 display:false 消息用户零可见——反馈矩阵修复）
          ctx.ui.notify(`Found ${existingPlans.length} existing plan file(s) in .tmp/plans — options sent to the model.`, "info");
          sendPlanContextMessage(
            pi,
            `[PLAN MODE] Found existing plan files:\n${existingPlans.map((p, i) => `  ${i + 1}. ${p}`).join("\n")}\n\n` +
            `Choose an option:\n` +
            `  a) Continue existing plan\n` +
            `  b) Implement existing plan\n` +
            `  c) Create new plan\n` +
            `  d) Cancel`,
          );
          return;
        }
      }

      handleEnterPlanMode(pi, planCtx, sessionId, ctx, state, args);
    },
  });
}

/**
 * /plan abort 唯一执行体（命令 abort 分支与 Host Bridge `plan.abort` 延迟方法共用
 * ——禁止第二套逻辑）：sessionId/state 解析 + exit 链单入口（D-B1-1）调用 + ExitResult
 * → notify 映射。动作清单（解散挂起/转移落盘/widget/工具集恢复/反馈文案）全在
 * exitPlanMode 内。非活跃格全谱（idle/终态）统一 warn 纠偏文案（原 isActive 前置
 * 检查的 info no-op 已由单入口检查极性取代，D-B1-1 行为变更）。
 */
export function runPlanAbort(
  pi: ExtensionAPI,
  planCtx: PlanCtx,
  ctx: ExtensionContext,
): void {
  const sessionId = ctx.sessionManager.getSessionId();
  const state = getPlanState(planCtx.states, sessionId, ctx);
  const result = exitPlanMode(pi, planCtx, sessionId, ctx, state, "command");
  ctx.ui.notify(result.message, result.level);
}

/** Handle /plan status subcommand */
function handleStatus(
  ctx: ExtensionContext,
  state: PlanState,
): void {
  if (!state.isActive) {
    ctx.ui.notify("No active plan mode.", "info");
    return;
  }
  const skillsLine = state.skills.length > 0 ? `\nSkills: ${state.skills.join(", ")}` : "";
  const docsLine = state.docs.length > 0 ? `\nDocuments: ${state.docs.map((d) => `${d.fileName} (v${d.version})`).join(", ")}` : "";
  ctx.ui.notify(
    `Plan: ${state.planFilePath}\nTemplate: ${state.templateName || "(not selected)"}${skillsLine}${docsLine}`,
    "info",
  );
}

/** Find existing plan.md files in .tmp/plans/ subdirectories */
function findExistingPlans(plansDir: string): string[] {
  try {
    return fs.readdirSync(plansDir)
      .filter((f) => {
        const subDir = path.join(plansDir, f);
        return fs.statSync(subDir).isDirectory() && fs.existsSync(path.join(subDir, "plan.md"));
      })
      .map((f) => path.join(plansDir, f, "plan.md"));
  } catch {
    return [];
  }
}

/**
 * plan 上下文消息单点（slash 通道 4 个 sendMessage 位共用形态）：custom message 注入
 * （display:false——提示词全文消费者是 LLM，用户感知走 plan widget 状态呈现，不占用户
 * 气泡）+ triggerTurn:true 保留原开轮语义。
 */
function sendPlanContextMessage(pi: ExtensionAPI, content: string): void {
  pi.sendMessage(
    { customType: PLAN_CONTEXT_CUSTOM_TYPE, content, display: false },
    { triggerTurn: true },
  );
}

/** E1 fail-fast 回复：不进入计划模式（不写 entry / 不限制工具 / 不注入计划提示词），回复可用技能清单与纠正命令 */
function reportUnknownSkills(pi: ExtensionAPI, ctx: ExtensionContext, resolution: Extract<SkillResolution, { ok: false }>): void {
  const available = resolution.available.length > 0
    ? resolution.available.map((n) => `  - ${n}`).join("\n")
    : "  (no skills installed)";
  const problem = resolution.missing.length > 0
    ? `unknown skill(s): ${resolution.missing.join(", ")}`
    : "--skills was given but no skill names followed it";
  // D10②：fail-fast 错误的用户可见性由 notify 承担（display:false 注入仅 LLM 可见）
  ctx.ui.notify(`Plan mode not entered: ${problem}`, "error");
  sendPlanContextMessage(
    pi,
    `[PLAN MODE] Failed to enter: ${problem}.\n\n` +
    `Available skills:\n${available}\n\n` +
    `Do NOT enter plan mode. Reply to the user listing the available skills and the corrected command, e.g. /plan <requirement> --skills <skill1>,<skill2>.`,
  );
}

/**
 * --template 系 fail-fast 回复（E1 同款形态）：不进入计划模式（不写 entry /
 * 不限制工具 / 不注入计划提示词），回复问题句（互斥/不存在/非 md，problem 内
 * 已带用法样例）。
 */
function reportTemplateFlagError(pi: ExtensionAPI, ctx: ExtensionContext, problem: string): void {
  // D10②：fail-fast 错误的用户可见性由 notify 承担（display:false 注入仅 LLM 可见）
  ctx.ui.notify(`Plan mode not entered: ${problem}`, "error");
  sendPlanContextMessage(
    pi,
    `[PLAN MODE] Failed to enter: ${problem}.\n\n` +
    `Do NOT enter plan mode. Reply to the user with the problem and the corrected command.`,
  );
}

/** Handle entering plan mode */
function handleEnterPlanMode(
  pi: ExtensionAPI,
  planCtx: PlanCtx,
  sessionId: string,
  ctx: ExtensionContext,
  state: PlanState,
  args: string,
): void {
  // flag 解析 + 校验先行：--template / --skills 任一校验失败 fail-fast，
  // 不产生任何进入动作（PlanModeBar 不出现：不写 entry / 不限制工具 / 不注入提示词）
  const parsed = parsePlanArgs(args);

  // 互斥 fail-fast（§3.1）：两 flag 同给先于一切值校验报错
  if (parsed.skills !== undefined && parsed.templatePath !== undefined) {
    reportTemplateFlagError(
      pi,
      ctx,
      "--template and --skills are mutually exclusive. Use one: /plan <requirement> --skills a,b | /plan <requirement> --template <path>",
    );
    return;
  }

  let templateAbsPath: string | undefined;
  let templateContent: string | undefined;
  if (parsed.templatePath !== undefined) {
    const resolution = resolveTemplateFile(parsed.templatePath, ctx.cwd);
    if (!resolution.ok) {
      reportTemplateFlagError(pi, ctx, resolution.problem);
      return;
    }
    // 全文在校验通过后、任何进入副作用（entry/工具限制）之前读好——读失败
    // （权限/竞态删除）同族 fail-fast，不留「已持久 isActive 但提示词没注入」
    // 的半进入态（D5）
    try {
      templateContent = fs.readFileSync(resolution.absPath, "utf-8");
    } catch {
      reportTemplateFlagError(pi, ctx, `Template file not readable: ${resolution.absPath}. ${TEMPLATE_USAGE_SAMPLE}`);
      return;
    }
    templateAbsPath = resolution.absPath;
  }

  // --skills E1 校验（互斥已判过后，走到这里 templatePath 必为 undefined）
  const requested = parsed.skills ?? [];
  if (parsed.skills !== undefined && requested.length === 0) {
    // 空 --skills 报错复用 resolveSkills 单源（C1 去重：空请求 → ok:false + 全量
    // available + 空 missing，报错文案不变）。TS 无法静态收窄「空请求恒 ok:false」，
    // 运行时 fail-fast 承载该不变量（tool.ts switch default 不可达断言同风格）
    const failed = resolveSkills(pi, requested);
    if (failed.ok) {
      throw new Error("plan: empty --skills must fail skill resolution (invariant)");
    }
    reportUnknownSkills(pi, ctx, failed);
    return;
  }
  let resolved: SkillRef[] = [];
  if (requested.length > 0) {
    const resolution = resolveSkills(pi, requested);
    if (!resolution.ok) {
      reportUnknownSkills(pi, ctx, resolution);
      return;
    }
    resolved = resolution.resolved;
  }

  const requirement = parsed.requirement;
  // 进入核心收敛到 enter.ts（plan(enter) tool 与 slash 命令共用）；本入口只负责
  // flag 解析/校验（上方）与提示词投递（下方 sendMessage custom message 注入）。
  // state 由 activatePlanMode 就地改 + persist（getPlanState 缓存同一对象）。
  const { state: activated, prompt } = activatePlanMode(pi, planCtx, sessionId, ctx, {
    requirement,
    skills: resolved,
    projectDir: ctx.cwd,
    ...(templateAbsPath !== undefined && templateContent !== undefined
      ? { template: { absPath: templateAbsPath, content: templateContent } }
      : {}),
  });
  // D10②：进入成功的用户可见性由 notify 承担（提示词注入 display:false 仅 LLM 可见；
  // widget 已呈激活态，notify 补命令反馈通道）
  ctx.ui.notify(`Plan mode entered: ${activated.planFilePath}`, "info");

  // Inject plan mode prompt as custom message（display/triggerTurn 语义见 sendPlanContextMessage。
  // 非 streaming 直调 _runAgentPrompt 跳过 prompt() 前置链，首轮 systemPrompt 叠加
  // 差异已登记为可接受——设计 §1.1-⑥ / §2.2 P1。tool 入口走 tool result）
  sendPlanContextMessage(pi, prompt);
}
